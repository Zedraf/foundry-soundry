/**
 * Soundry library check: find tracks whose files are missing and tracks that are
 * heavy to stream, and convert heavy ones to Ogg Opus with one click.
 */
import { MODULE_ID } from "./crossfade.js";
import { canConvert, toOggOpus, MAX_CONVERT_SECONDS } from "./convert.js";
import { LoopMaker } from "./loopmaker.js";

const { ApplicationV2, DialogV2 } = foundry.applications.api;

const MB = 1024 * 1024;
/** Lossless files bigger than this are worth converting. */
const LOSSLESS_LIMIT = 8 * MB;
/** Any file bigger than this is worth converting. */
const SIZE_LIMIT = 20 * MB;
const LOSSLESS = new Set(["flac", "wav", "aiff", "aif"]);
const CONCURRENCY = 6;

function escape(text) {
  const div = document.createElement("div");
  div.textContent = text ?? "";
  return div.innerHTML;
}

const formatSize = bytes => bytes == null ? "?" : bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

function extOf(path) {
  const clean = decodeURIComponent(String(path).split(/[?#]/)[0]);
  return clean.includes(".") ? clean.split(".").pop().toLowerCase() : "";
}

/** Is the file stored in Foundry's own Data folder, where we can write a converted copy? */
function isLocal(path) {
  return !/^[a-z]+:\/\//i.test(path) || path.startsWith(window.location.origin);
}

async function probe(path) {
  try {
    const res = await fetch(path, { method: "HEAD", cache: "no-store" });
    const length = Number(res.headers.get("content-length"));
    return { status: res.status, ok: res.ok, size: Number.isFinite(length) && length > 0 ? length : null };
  } catch (err) {
    return { status: 0, ok: false, size: null, error: err.message };
  }
}

/** Scan every track in every playlist. Each unique file is checked once. */
export async function scanLibrary({ onProgress } = {}) {
  const byPath = new Map();
  for (const playlist of game.playlists) {
    for (const ps of playlist.sounds) {
      if (!ps.path) continue;
      if (!byPath.has(ps.path)) byPath.set(ps.path, []);
      byPath.get(ps.path).push(ps);
    }
  }
  const paths = [...byPath.keys()];
  const results = [];
  let done = 0;
  const worker = async () => {
    while (paths.length) {
      const path = paths.shift();
      const info = await probe(path);
      const ext = extOf(path);
      const heavy = info.ok && info.size != null && ((LOSSLESS.has(ext) && info.size > LOSSLESS_LIMIT) || info.size > SIZE_LIMIT);
      results.push({
        path, ext, ...info,
        sounds: byPath.get(path),
        state: !info.ok ? (info.status === 404 ? "missing" : "unreachable") : heavy ? "heavy" : "ok"
      });
      onProgress?.(++done, byPath.size);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const order = { missing: 0, unreachable: 1, heavy: 2, ok: 3 };
  results.sort((a, b) => order[a.state] - order[b.state] || (b.size ?? 0) - (a.size ?? 0));
  return results;
}

/** Read a file's duration from its metadata without downloading all of it. */
function durationOf(path) {
  return new Promise(resolve => {
    const el = new Audio();
    el.preload = "metadata";
    const done = value => { el.removeAttribute("src"); el.load(); resolve(value); };
    el.onloadedmetadata = () => done(Number.isFinite(el.duration) ? el.duration : 0);
    el.onerror = () => done(0);
    setTimeout(() => done(0), 15000);
    el.src = path;
  });
}

/** Convert one file, upload the .ogg next to it and point every track that used it at the new file. */
export async function convertEntry(entry, { onProgress } = {}) {
  if (!isLocal(entry.path)) throw new Error("This file is hosted elsewhere, so Soundry cannot save a converted copy.");
  if (entry.sounds.some(ps => ps.playing)) throw new Error("Stop this track before converting it.");
  // Check the length first: decoding a very long track would use too much memory.
  const seconds = await durationOf(entry.path);
  if (seconds > MAX_CONVERT_SECONDS) {
    const err = new Error("Too long to convert");
    err.tooLong = true;
    throw err;
  }
  const bytes = await (await fetch(entry.path, { cache: "no-store" })).arrayBuffer();
  const blob = await toOggOpus(bytes, { onProgress });

  const relative = decodeURIComponent(entry.path.replace(window.location.origin + "/", "").split(/[?#]/)[0]);
  const slash = relative.lastIndexOf("/");
  const dir = slash >= 0 ? relative.slice(0, slash) : "";
  const base = relative.slice(slash + 1).replace(/\.[^.]+$/, "");
  const file = new File([blob], `${base}.ogg`, { type: "audio/ogg" });

  const FilePicker = foundry.applications.apps.FilePicker.implementation;
  const response = await FilePicker.upload("data", dir, file, {}, { notify: false });
  const newPath = response?.path;
  if (!newPath) throw new Error(response?.message ?? "Upload failed.");

  for (const ps of entry.sounds) {
    // Foundry rebuilds the sound after a path change, which can throw before audio is unlocked; the change is saved regardless.
    try { await ps.update({ path: newPath }); }
    catch (err) { if (ps.path !== newPath) throw err; }
  }
  return { newPath, before: entry.size, after: blob.size };
}

export class LibraryApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "soundry-library",
    classes: ["soundry-library"],
    tag: "section",
    window: { title: "Soundry library check", icon: "fa-solid fa-stethoscope", resizable: true },
    position: { width: 720, height: 560 }
  };

  static #instance;
  static get instance() { return (this.#instance ??= new this()); }
  static open() { return this.instance.render({ force: true }); }

  results = null;
  scanning = null;
  busy = new Map();   // path -> progress text
  converter = null;

  async _prepareContext() {
    this.converter ??= await canConvert();
    return {};
  }

  async _renderHTML() {
    const el = document.createElement("div");
    el.className = "soundry-body";
    if (!this.results) {
      el.innerHTML = `
        <div class="lib-empty">
          <i class="fa-solid fa-stethoscope"></i>
          <p>Check every playlist for missing files and tracks that are slow to stream.</p>
          <button type="button" class="soundry-btn primary" data-action-scan ${this.scanning ? "disabled" : ""}>
            <i class="fa-solid ${this.scanning ? "fa-spinner fa-spin" : "fa-magnifying-glass"}"></i> ${this.scanning ? escape(this.scanning) : "Check library"}</button>
        </div>`;
      return el;
    }
    const count = s => this.results.filter(r => r.state === s).length;
    const missing = count("missing") + count("unreachable");
    const heavy = this.results.filter(r => r.state === "heavy");
    const heavySize = heavy.reduce((sum, r) => sum + (r.size ?? 0), 0);
    const tracks = r => r.sounds.map(ps => `${escape(ps.parent.name)} › ${escape(ps.name)}`).join("<br>");
    const row = r => {
      const busy = this.busy.get(r.path);
      let action = "";
      if (r.state === "missing" || r.state === "unreachable") {
        action = `<button type="button" class="soundry-btn" data-remove="${escape(r.path)}" title="Delete these tracks from their playlists"><i class="fa-solid fa-trash"></i> Remove</button>`;
      } else if (r.state === "heavy") {
        action = r.note ? `<span class="lib-note">${escape(r.note)}</span>`
          : busy ? `<span class="lib-busy" data-busy="${escape(r.path)}">${escape(busy)}</span>`
          : this.converter && isLocal(r.path) ? `<button type="button" class="soundry-btn" data-convert="${escape(r.path)}" title="Make a smaller Ogg Opus copy and switch the track to it"><i class="fa-solid fa-wand-magic-sparkles"></i> Convert</button>`
          : `<span class="lib-note">${this.converter ? "Hosted elsewhere" : "Browser can't convert"}</span>`;
      }
      const label = { missing: "Missing", unreachable: "Unreachable", heavy: "Heavy", ok: "OK" }[r.state];
      return `<tr class="lib-${r.state}">
        <td><span class="lib-state">${label}</span></td>
        <td><div class="lib-track">${tracks(r)}</div><div class="lib-path">${escape(decodeURIComponent(r.path))}</div></td>
        <td class="lib-size">${r.ok ? `${formatSize(r.size)}<small>${escape(r.ext.toUpperCase())}</small>` : `<small>HTTP ${r.status || "error"}</small>`}</td>
        <td class="lib-action">${action}</td>
      </tr>`;
    };
    const problems = this.results.filter(r => r.state !== "ok");
    el.innerHTML = `
      <nav class="soundry-toolbar">
        <div class="lib-summary">
          <span class="chip ${missing ? "bad" : ""}"><b>${missing}</b> missing</span>
          <span class="chip ${heavy.length ? "warn" : ""}"><b>${heavy.length}</b> heavy · ${formatSize(heavySize)}</span>
          <span class="chip"><b>${count("ok")}</b> fine</span>
        </div>
        <div class="soundry-actions">
          ${missing ? `<button type="button" class="soundry-btn danger" data-action-remove-all><i class="fa-solid fa-trash"></i> Remove all missing</button>` : ""}
          ${heavy.length && this.converter ? `<button type="button" class="soundry-btn primary" data-action-convert-all ${this.busy.size ? "disabled" : ""}><i class="fa-solid fa-wand-magic-sparkles"></i> Convert all heavy</button>` : ""}
          <button type="button" class="soundry-btn" data-action-loop title="Make a track loop without a seam"><i class="fa-solid fa-infinity"></i> Loop maker</button>
          <button type="button" class="soundry-btn" data-action-scan ${this.busy.size ? "disabled" : ""}><i class="fa-solid fa-rotate"></i> Check again</button>
        </div>
      </nav>
      ${problems.length ? `<table class="lib-table"><tbody>${problems.map(row).join("")}</tbody></table>`
        : `<div class="lib-empty"><i class="fa-solid fa-circle-check"></i><p>All ${this.results.length} files are present and light enough to stream.</p></div>`}
      <footer class="soundry-hint">Heavy: lossless over ${LOSSLESS_LIMIT / MB} MB or any file over ${SIZE_LIMIT / MB} MB. Convert makes an Ogg Opus copy (160 kbps) next to the original and switches the track to it. The original file is kept.</footer>`;
    return el;
  }

  _replaceHTML(result, content) {
    content.replaceChildren(result);
  }

  _onRender() {
    const root = this.element;
    root.querySelectorAll("[data-action-scan]").forEach(b => b.addEventListener("click", () => this.scan()));
    root.querySelector("[data-action-loop]")?.addEventListener("click", () => LoopMaker.open());
    root.querySelector("[data-action-remove-all]")?.addEventListener("click", () => this.remove(this.results.filter(r => !r.ok)));
    root.querySelector("[data-action-convert-all]")?.addEventListener("click", () => this.convert(this.results.filter(r => r.state === "heavy" && !r.note && isLocal(r.path))));
    root.querySelectorAll("[data-remove]").forEach(b => b.addEventListener("click", () => this.remove(this.results.filter(r => r.path === b.dataset.remove))));
    root.querySelectorAll("[data-convert]").forEach(b => b.addEventListener("click", () => this.convert(this.results.filter(r => r.path === b.dataset.convert))));
  }

  async scan() {
    this.results = null;
    this.scanning = "Checking…";
    this.render();
    try {
      this.results = await scanLibrary({ onProgress: (done, total) => {
        this.scanning = `Checking ${done} of ${total}…`;
        const btn = this.element?.querySelector("[data-action-scan]");
        if (btn) btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${this.scanning}`;
      } });
    } finally {
      this.scanning = null;
      this.render();
    }
  }

  async remove(entries) {
    const sounds = entries.flatMap(r => r.sounds);
    if (!sounds.length) return;
    const ok = await DialogV2.confirm({
      window: { title: "Remove missing tracks" },
      content: `<p>Delete ${sounds.length} track${sounds.length === 1 ? "" : "s"} whose file${sounds.length === 1 ? " is" : "s are"} missing from ${new Set(sounds.map(s => s.parent.id)).size} playlist(s)? This can't be undone.</p>`,
      rejectClose: false
    });
    if (!ok) return;
    const byPlaylist = new Map();
    for (const ps of sounds) {
      if (!byPlaylist.has(ps.parent)) byPlaylist.set(ps.parent, []);
      byPlaylist.get(ps.parent).push(ps.id);
    }
    for (const [playlist, ids] of byPlaylist) await playlist.deleteEmbeddedDocuments("PlaylistSound", ids);
    const gone = new Set(entries.map(r => r.path));
    this.results = this.results.filter(r => !gone.has(r.path));
    ui.notifications.info(`Soundry: removed ${sounds.length} missing track${sounds.length === 1 ? "" : "s"}.`);
    this.render();
  }

  async convert(entries) {
    let saved = 0, converted = 0;
    for (const entry of entries) this.busy.set(entry.path, "Waiting…");
    this.render();
    for (const entry of entries) {
      const update = text => {
        this.busy.set(entry.path, text);
        const cell = [...(this.element?.querySelectorAll(".lib-busy") ?? [])].find(c => c.dataset.busy === entry.path);
        if (cell) cell.textContent = text;
      };
      try {
        update("Loading…");
        const result = await convertEntry(entry, { onProgress: f => update(`Converting ${Math.round(f * 100)}%`) });
        Object.assign(entry, { path: result.newPath, size: result.after, ext: "ogg", state: "ok" });
        saved += (result.before ?? 0) - result.after;
        converted++;
      } catch (err) {
        if (err.tooLong) { entry.note = `Too long to convert here (over ${MAX_CONVERT_SECONDS / 60} min)`; continue; }
        console.error(`${MODULE_ID} | Conversion failed for ${entry.path}`, err);
        ui.notifications.error(`Soundry: couldn't convert ${decodeURIComponent(entry.path.split("/").pop())}: ${err.message}`);
      } finally {
        this.busy.delete(entry.path);
        this.render();
      }
    }
    if (converted) ui.notifications.info(`Soundry: converted ${converted} track${converted === 1 ? "" : "s"}, ${formatSize(saved)} lighter to stream. The original files are still in your Data folder.`);
  }
}

export function registerLibrarySettings() {
  game.settings.registerMenu(MODULE_ID, "libraryCheck", {
    name: "Library check",
    label: "Check library",
    hint: "Find tracks with missing files and convert heavy files (FLAC, WAV, very large MP3s) to Ogg Opus so they stream quickly.",
    icon: "fa-solid fa-stethoscope",
    type: class extends LibraryApp { static DEFAULT_OPTIONS = { id: "soundry-library-menu" }; },
    restricted: true
  });
}

export function installLibrary() {
  const mod = game.modules.get(MODULE_ID);
  if (mod) mod.api = { ...(mod.api ?? {}), openLibrary: () => LibraryApp.open(), scanLibrary, convertEntry };
}
