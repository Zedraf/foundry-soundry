/**
 * Soundry conversion: turn a heavy audio file (FLAC, WAV, big MP3) into Ogg Opus
 * inside the GM's browser, using the browser's own decoder and WebCodecs encoder.
 * No server tools or downloads are needed.
 */

const RATE = 48000;            // Opus always runs at 48 kHz
const DEFAULT_PRESKIP = 312;   // libopus encoder lookahead at 48 kHz
const BLOCK = RATE;            // feed the encoder one second at a time

/** Longest track we will decode in one go (decoded audio lives in memory). */
export const MAX_CONVERT_SECONDS = 20 * 60;

export async function canConvert() {
  if (typeof AudioEncoder === "undefined") return false;
  try {
    const { supported } = await AudioEncoder.isConfigSupported({ codec: "opus", sampleRate: RATE, numberOfChannels: 2, bitrate: 160000 });
    return !!supported;
  } catch { return false; }
}

/** Decode audio bytes at 48 kHz (what Opus needs). */
export async function decodeAudio(bytes) {
  const decoder = new OfflineAudioContext(2, 1, RATE);
  const audio = await decoder.decodeAudioData(bytes);
  if (audio.duration > MAX_CONVERT_SECONDS) {
    const err = new Error(`Track is ${Math.round(audio.duration / 60)} minutes long; Soundry handles tracks up to ${MAX_CONVERT_SECONDS / 60} minutes.`);
    err.tooLong = true;
    throw err;
  }
  return audio;
}

/**
 * Convert audio bytes to an Ogg Opus Blob.
 * @param {ArrayBuffer} bytes      the original file
 * @param {object} [options]
 * @param {number} [options.bitrate=160000]
 * @param {(fraction:number)=>void} [options.onProgress]
 */
export async function toOggOpus(bytes, { bitrate = 160000, onProgress } = {}) {
  const audio = await decodeAudio(bytes);
  const channels = Math.min(2, audio.numberOfChannels);
  const planes = Array.from({ length: channels }, (_, c) => audio.getChannelData(c));
  return encodeOggOpus(planes, { inputRate: audio.sampleRate, bitrate, onProgress });
}

/**
 * Encode 48 kHz planar samples (one Float32Array per channel) as an Ogg Opus Blob.
 */
export async function encodeOggOpus(planes, { inputRate = RATE, bitrate = 160000, onProgress } = {}) {
  const channels = planes.length;
  const total = planes[0].length;

  const packets = [];
  let preSkip = DEFAULT_PRESKIP;
  let failure = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      packets.push({ data, samples: Math.round((chunk.duration ?? 20000) * RATE / 1e6) });
      const desc = meta?.decoderConfig?.description;
      if (desc) {
        const head = new Uint8Array(desc instanceof ArrayBuffer ? desc : desc.buffer ?? desc);
        if (head.length >= 12 && String.fromCharCode(...head.slice(0, 8)) === "OpusHead") preSkip = head[10] | (head[11] << 8);
      }
    },
    error: e => { failure = e; }
  });
  encoder.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: channels, bitrate });

  for (let start = 0; start < total; start += BLOCK) {
    if (failure) break;
    const frames = Math.min(BLOCK, total - start);
    const data = new Float32Array(frames * channels);
    for (let c = 0; c < channels; c++) data.set(planes[c].subarray(start, start + frames), c * frames);
    const chunk = new AudioData({ format: "f32-planar", sampleRate: RATE, numberOfFrames: frames, numberOfChannels: channels, timestamp: Math.round(start * 1e6 / RATE), data });
    encoder.encode(chunk);
    chunk.close();
    // Let the encoder catch up so memory stays flat, and report progress.
    if (encoder.encodeQueueSize > 8) await new Promise(r => setTimeout(r, 0));
    onProgress?.(Math.min(0.99, (start + frames) / total));
  }
  await encoder.flush();
  encoder.close();
  if (failure) throw failure;
  onProgress?.(1);

  return new Blob(muxOgg(packets, { channels, preSkip, inputRate, totalSamples: total }), { type: "audio/ogg" });
}

/* ---------- Seamless loops ---------- */

/** First and last sample above the threshold (about -50 dB), so silent lead-ins and tails don't break the loop. */
export function audibleRange(planes, threshold = 0.0032) {
  const length = planes[0].length;
  const loud = i => planes.some(p => Math.abs(p[i]) > threshold);
  let start = 0, end = length;
  while (start < length && !loud(start)) start++;
  while (end > start && !loud(end - 1)) end--;
  return start < end ? [start, end] : [0, length];
}

/**
 * Chromium's Ogg Opus decoder (used by Chrome, Edge and Foundry's desktop app)
 * drops the last pre-skip's worth of samples (312 at 48 kHz). Loop files carry
 * that many extra samples, continuing from the loop start, so the decoded file
 * ends exactly where the loop begins again.
 */
export function padForDecoder(planes, samples = DEFAULT_PRESKIP) {
  return planes.map(p => {
    const out = new Float32Array(p.length + samples);
    out.set(p, 0);
    out.set(p.subarray(0, samples), p.length);
    return out;
  });
}

/**
 * Make a track loop without a seam: its last `blend` seconds are crossfaded
 * (equal power) into its first `blend` seconds, and the loop restarts right
 * after the blended part. Returns new planes, shorter by the blend length.
 */
export function makeSeamless(planes, { blend = 3, trim = true, rate = RATE } = {}) {
  const [from, to] = trim ? audibleRange(planes) : [0, planes[0].length];
  const length = to - from;
  const n = Math.min(Math.round(blend * rate), Math.floor(length / 3));
  const outLength = length - n;
  const body = length - 2 * n;
  return planes.map(src => {
    const x = src.subarray(from, to);
    const out = new Float32Array(outLength);
    out.set(x.subarray(n, n + body), 0);
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n;
      out[body + i] = x[length - n + i] * Math.cos(t * Math.PI / 2) + x[i] * Math.sin(t * Math.PI / 2);
    }
    return out;
  });
}

/* ---------- Ogg container ---------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    table[i] = r >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  return crc >>> 0;
}

function page({ packets, granule, serial, sequence, flags }) {
  const lacing = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) { lacing.push(255); n -= 255; }
    lacing.push(n);
  }
  const bodyLength = packets.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(27 + lacing.length + bodyLength);
  const view = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  out[4] = 0;
  out[5] = flags;
  view.setBigInt64(6, BigInt(granule), true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let offset = 27 + lacing.length;
  for (const p of packets) { out.set(p, offset); offset += p.length; }
  view.setUint32(22, crc32(out), true);
  return out;
}

function opusHead({ channels, preSkip, inputRate }) {
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer);
  head.set(new TextEncoder().encode("OpusHead"), 0);
  head[8] = 1;
  head[9] = channels;
  view.setUint16(10, preSkip, true);
  view.setUint32(12, inputRate, true);
  view.setInt16(16, 0, true);
  head[18] = 0;
  return head;
}

function opusTags() {
  const vendor = new TextEncoder().encode("Soundry");
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  const view = new DataView(tags.buffer);
  tags.set(new TextEncoder().encode("OpusTags"), 0);
  view.setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  view.setUint32(12 + vendor.length, 0, true);
  return tags;
}

/** Pack Opus packets into Ogg pages of about one second each. */
export function muxOgg(packets, { channels, preSkip, inputRate, totalSamples }) {
  const serial = (Math.random() * 0xffffffff) >>> 0;
  let sequence = 0;
  const pages = [
    page({ packets: [opusHead({ channels, preSkip, inputRate })], granule: 0, serial, sequence: sequence++, flags: 0x02 }),
    page({ packets: [opusTags()], granule: 0, serial, sequence: sequence++, flags: 0 })
  ];
  const end = preSkip + totalSamples;
  let granule = preSkip;
  let batch = [];
  let segments = 0;
  const flush = last => {
    pages.push(page({ packets: batch.map(p => p.data), granule: last ? end : Math.min(granule, end), serial, sequence: sequence++, flags: last ? 0x04 : 0 }));
    batch = [];
    segments = 0;
  };
  packets.forEach((p, i) => {
    const needed = Math.floor(p.data.length / 255) + 1;
    if (batch.length && (segments + needed > 255 || batch.length >= 50)) flush(false);
    batch.push(p);
    segments += needed;
    granule += p.samples;
    if (i === packets.length - 1) flush(true);
  });
  return pages;
}
