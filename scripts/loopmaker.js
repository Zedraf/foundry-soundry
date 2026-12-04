/**
 * Soundry loop maker: turn a track that doesn't loop cleanly into one that does.
 * The end of the track is crossfaded into its start and saved as a new Ogg Opus
 * file next to the original. The track is switched to it, set to repeat, and
 * marked seamless so it plays from memory without a gap at the loop point.
 */
import { MODULE_ID } from "./crossfade.js";
import { canConvert, decodeAudio, makeSeamless, padForDecoder, encodeOggOpus, MAX_CONVERT_SECONDS } from "./convert.js";

const { ApplicationV2 } = foundry.applications.api;
const RATE = 48000;
const PREVIEW_SECONDS = 5;

function escape(text) {
  const div = document.createElement("div");
  div.textContent = text ?? "";
  return div.innerHTML;
}

const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Upload a Blob next to a track's current file and return the new path. */
async function uploadNextTo(path, blob, suffix) {
  const relative = decodeURIComponent(path.replace(window.location.origin + "/", "").split(/[?#]/)[0]);
  const slash = relative.lastIndexOf("/");
  const dir = slash >= 0 ? relative.slice(0, slash) : "";
  const base = relative.slice(slash + 1).replace(/\.[^.]+$/, "");
  const file = new File([blob], `${base}${suffix}.ogg`, { type: "audio/ogg" });
  const FilePicker = foundry.applications.apps.FilePicker.implementation;
  const response = await FilePicker.upload("data", dir, file, {}, { notify: false });
  if (!response?.path) throw new Error(response?.message ?? "Upload failed.");
  return response.path;
}

export class LoopMaker extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "soundry-loop-maker",
    classes: ["soundry-loop-maker"],
    tag: "section",
    window: { title: "Soundry loop maker", icon: "fa-solid fa-infinity", resizable: true },
    position: { width: 520, height: "auto" }
  };

  static #instance;
  static open(ps) {
    const app = (this.#instance ??= new this());
    if (ps) app.select(ps.uuid);
    return app.render({ force: true });
  }

  uuid = null;
  blend = 3;
  trim = true;
  replace = true;
  status = "";
  busy = false;
  audio = null;       // decoded source, cached per track
  audioFor = null;
  preview = null;
  supported = null;

  select(uuid) {
    if (uuid === this.uuid) return;
    this.stopPreview();
    this.uuid = uuid;
    this.audio = null;
    this.audioFor = null;
    this.status = "";
  }

  get track() { return this.uuid ? fromUuidSync(this.uuid) : null; }

  async _prepareContext() {
    this.supported ??= await canConvert();
    return {};
  }

  async _renderHTML() {
    const ps = this.track;
    const options = game.playlists.contents.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)).map(p => {
      const tracks = p.sounds.contents.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name))
        .map(s => `<option value="${s.uuid}" ${s.uuid === this.uuid ? "selected" : ""}>${escape(s.name)}</option>`).join("");
      return tracks ? `<optgroup label="${escape(p.name)}">${tracks}</optgroup>` : "";
    }).join("");
    const el = document.createElement("div");
    el.className = "soundry-body";
    const already = ps?.getFlag(MODULE_ID, "seamless");
    el.innerHTML = `
      <p class="lm-intro">Blends the end of a track into its start, so it loops with no seam. The result is saved as a new file next to the original, which is kept.</p>
      <label class="lm-row"><span>Track</span>
        <select class="lm-track"><option value="">Choose a track…</option>${options}</select></label>
      <label class="lm-row"><span>Blend</span>
        <input type="range" class="lm-blend" min="1" max="10" step="0.5" value="${this.blend}" style="--fill:${(this.blend - 1) / 9 * 100}%">
        <em class="lm-blend-value">${this.blend} s</em></label>
      <label class="lm-check"><input type="checkbox" class="lm-trim" ${this.trim ? "checked" : ""}> Trim silence at the start and end first</label>
      <label class="lm-check"><input type="checkbox" class="lm-replace" ${this.replace ? "checked" : ""}> Switch this track to the loop (otherwise add the loop as a new track)</label>
      ${already ? `<p class="lm-note"><i class="fa-solid fa-circle-check"></i> This track is already a seamless loop.</p>` : ""}
      ${!this.supported ? `<p class="lm-note bad">This browser can't encode Opus. Use Chrome, Edge or Foundry's desktop app.</p>` : ""}
      <div class="lm-actions">
        <button type="button" class="soundry-btn" data-action-preview ${!ps || this.busy ? "disabled" : ""}><i class="fa-solid ${this.preview ? "fa-stop" : "fa-headphones"}"></i> ${this.preview ? "Stop preview" : "Preview the loop point"}</button>
        <button type="button" class="soundry-btn primary" data-action-create ${!ps || this.busy || !this.supported ? "disabled" : ""}><i class="fa-solid fa-infinity"></i> Make seamless loop</button>
      </div>
      <p class="lm-status">${escape(this.status)}</p>`;
    return el;
  }

  _replaceHTML(result, content) { content.replaceChildren(result); }

  _onRender() {
    const root = this.element;
    root.querySelector(".lm-track").addEventListener("change", ev => { this.select(ev.target.value || null); this.render(); });
    const blend = root.querySelector(".lm-blend");
    blend.addEventListener("input", () => {
      this.blend = Number(blend.value);
      blend.style.setProperty("--fill", `${(this.blend - 1) / 9 * 100}%`);
      root.querySelector(".lm-blend-value").textContent = `${this.blend} s`;
    });
    blend.addEventListener("change", () => { if (this.preview) this.startPreview(); });
    root.querySelector(".lm-trim").addEventListener("change", ev => { this.trim = ev.target.checked; if (this.preview) this.startPreview(); });
    root.querySelector(".lm-replace").addEventListener("change", ev => { this.replace = ev.target.checked; });
    root.querySelector("[data-action-preview]").addEventListener("click", () => this.preview ? this.stopPreview(true) : this.startPreview());
    root.querySelector("[data-action-create]").addEventListener("click", () => this.create());
  }

  async _onClose(options) {
    this.stopPreview();
    return super._onClose?.(options);
  }

  setStatus(text) {
    this.status = text;
    const el = this.element?.querySelector(".lm-status");
    if (el) el.textContent = text;
  }

  async source() {
    const ps = this.track;
    if (!ps) throw new Error("Choose a track first.");
    if (this.audio && this.audioFor === ps.path) return this.audio;
    this.setStatus("Loading the track…");
    const bytes = await (await fetch(ps.path, { cache: "no-store" })).arrayBuffer();
    this.audio = await decodeAudio(bytes);
    this.audioFor = ps.path;
    return this.audio;
  }

  planes(audio) {
    const channels = Math.min(2, audio.numberOfChannels);
    return Array.from({ length: channels }, (_, c) => audio.getChannelData(c));
  }

  /** Play the last few seconds of the loop straight into its start, on this computer only. */
  async startPreview() {
    this.stopPreview();
    try {
      const audio = await this.source();
      const loop = makeSeamless(this.planes(audio), { blend: this.blend, trim: this.trim });
      const n = Math.min(PREVIEW_SECONDS * RATE, Math.floor(loop[0].length / 2));
      const ctx = new AudioContext({ sampleRate: RATE });
      const buffer = ctx.createBuffer(loop.length, n * 2, RATE);
      loop.forEach((p, c) => {
        const ch = buffer.getChannelData(c);
        ch.set(p.subarray(p.length - n), 0);
        ch.set(p.subarray(0, n), n);
      });
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      src.onended = () => { if (this.preview?.src === src) this.stopPreview(true); };
      src.start();
      this.preview = { ctx, src };
      this.setStatus(`Playing ${PREVIEW_SECONDS} s before and after the loop point (only you hear this). The loop point is halfway.`);
      this.render();
    } catch (err) {
      this.setStatus(err.message);
    }
  }

  stopPreview(rerender = false) {
    if (!this.preview) return;
    try { this.preview.src.stop(); } catch { /* already stopped */ }
    this.preview.ctx.close();
    this.preview = null;
    if (rerender) this.render();
  }

  async create() {
    const ps = this.track;
    if (!ps || this.busy) return;
    this.stopPreview();
    this.busy = true;
    this.render();
    try {
      const audio = await this.source();
      const loop = makeSeamless(this.planes(audio), { blend: this.blend, trim: this.trim });
      const seconds = loop[0].length / RATE;
      const blob = await encodeOggOpus(padForDecoder(loop), { inputRate: audio.sampleRate, onProgress: f => this.setStatus(`Encoding ${Math.round(f * 100)}%`) });
      this.setStatus("Saving…");
      const path = await uploadNextTo(ps.path, blob, " (loop)");
      const flags = { [MODULE_ID]: { seamless: true } };
      if (this.replace) {
        // Foundry rebuilds the sound after a path change, which can throw before audio is unlocked; the change is saved regardless.
        try { await ps.update({ path, repeat: true, flags }); }
        catch (err) { if (ps.path !== path) throw err; }
      } else {
        await ps.parent.createEmbeddedDocuments("PlaylistSound", [{ name: `${ps.name} (loop)`, path, repeat: true, volume: ps.volume, flags }]);
      }
      this.audio = null;
      this.setStatus(`Done: a ${fmt(seconds)} seamless loop (${(blob.size / 1048576).toFixed(1)} MB). ${this.replace ? "The track now uses it and repeats." : "It was added to the playlist."}`);
      ui.notifications.info(`Soundry: ${ps.name} now loops seamlessly.`);
    } catch (err) {
      console.error(`${MODULE_ID} | Loop maker failed`, err);
      this.setStatus(err.tooLong ? `Tracks over ${MAX_CONVERT_SECONDS / 60} minutes are too long to process here.` : `Couldn't make the loop: ${err.message}`);
    } finally {
      this.busy = false;
      this.render();
    }
  }
}

export function installLoopMaker() {
  // Playlists sidebar: right-click a track.
  Hooks.on("getPlaylistSoundContextOptions", (app, options) => {
    if (!game.user.isGM) return;
    options.push({
      label: "Make seamless loop",
      icon: "fa-solid fa-infinity",
      onClick: (event, li) => {
        const ps = game.playlists.get(li.dataset.playlistId)?.sounds.get(li.dataset.soundId);
        if (ps) LoopMaker.open(ps);
      }
    });
  });
  const mod = game.modules.get(MODULE_ID);
  if (mod) mod.api = { ...(mod.api ?? {}), openLoopMaker: uuid => LoopMaker.open(uuid ? fromUuidSync(uuid) : null) };
}
