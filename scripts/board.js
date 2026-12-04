/**
 * Soundry board: a Stream Deck-style grid of big buttons for the GM.
 * Drag a playlist or a track from the Playlists sidebar onto a button.
 * Click plays or stops it. Right-click edits its label and colour.
 */
import { MODULE_ID } from "./crossfade.js";
import { BoardMixing, Graph, MixerApp, getMixer } from "./mixer.js";
import { LibraryApp } from "./library.js";
import { LoopMaker } from "./loopmaker.js";
import { moodsBarHTML, activateMoodsBar, stopMood } from "./moods.js";
import { loopMode, nextLoopMode, setLoopMode } from "./loop.js";

const { toVolume, toInput, pct, throttle, busOf, playlistGain } = BoardMixing;

const { ApplicationV2, DialogV2 } = foundry.applications.api;
const SETTING = "board";

const DEFAULT_BOARD = { columns: 5, rows: 3, pages: [{ name: "Music", pads: {} }] };

export function registerBoardSettings() {
  game.settings.register(MODULE_ID, SETTING, {
    scope: "world",
    config: false,
    type: Object,
    default: DEFAULT_BOARD
  });
  game.keybindings.register(MODULE_ID, "toggleBoard", {
    name: "Open or close the Soundry board",
    editable: [],
    restricted: true,
    onDown: () => { SoundBoard.toggle(); return true; }
  });
}

function loadBoard() {
  const board = foundry.utils.deepClone(game.settings.get(MODULE_ID, SETTING) ?? DEFAULT_BOARD);
  board.columns ??= 5;
  board.rows ??= 3;
  if (!board.pages?.length) board.pages = [{ name: "Music", pads: {} }];
  return board;
}

function escape(text) {
  const div = document.createElement("div");
  div.textContent = text ?? "";
  return div.innerHTML;
}

/** What a pad points at, and whether it is playing right now. */
function resolvePad(pad) {
  if (!pad?.uuid) return null;
  const doc = fromUuidSync(pad.uuid);
  if (!doc) return { missing: true };
  if (doc.documentName === "PlaylistSound") {
    return { doc, kind: "track", playing: doc.playing, sound: doc.sound, defaultLabel: doc.name, sub: doc.parent?.name, level: doc.volume ?? 1 };
  }
  if (doc.documentName === "Playlist") {
    const current = doc.sounds.find(s => s.playing);
    return { doc, kind: "playlist", playing: doc.playing, sound: current?.sound, defaultLabel: doc.name, sub: current?.name ?? `${doc.sounds.size} tracks`, level: playlistGain(doc) };
  }
  return { missing: true };
}

const LOOP_LOOK = {
  playlist: { icon: "fa-repeat", label: "Loop playlist", on: true },
  track: { icon: "fa-repeat", label: "Loop track", on: true, one: true },
  off: { icon: "fa-repeat", label: "No loop", on: false }
};

/** The loop button for a pad: a track toggles its own repeat, a playlist cycles its mode. */
function loopButton(info, slot) {
  const mode = info.kind === "track" ? (info.doc.repeat ? "track" : "off") : loopMode(info.doc);
  const look = LOOP_LOOK[mode];
  const next = info.kind === "track" ? (info.doc.repeat ? "Click to stop looping" : "Click to loop this track")
    : `Click for: ${LOOP_LOOK[nextLoopMode(info.doc)].label.toLowerCase()}`;
  return `<button type="button" class="pad-loop ${look.on ? "on" : ""}" data-loop="${slot}" title="${look.label}. ${next}">
    <i class="fa-solid ${look.icon}"></i>${look.one ? "<b>1</b>" : ""}</button>`;
}

async function cycleLoop(info) {
  if (info.kind === "track") return info.doc.update({ repeat: !info.doc.repeat });
  return setLoopMode(info.doc, nextLoopMode(info.doc));
}

function padBus(info, mixer) {
  if (!info?.doc) return null;
  const { doc, kind } = info;
  const ps = kind === "track" ? doc : (doc.sounds.contents[0] ?? { parent: doc, getFlag: () => undefined, channel: doc.channel });
  const id = kind === "track" ? busOf(doc, mixer) : (doc.getFlag(MODULE_ID, "bus") ?? busOf(ps, mixer));
  return mixer.busses.find(b => b.id === id) ?? mixer.busses[0];
}

const saveTrackVolume = throttle((doc, volume) => doc.update({ volume }), 150);
const savePlaylistGain = throttle((doc, gain) => doc.setFlag(MODULE_ID, "gain", gain), 150);

async function togglePad(pad) {
  const info = resolvePad(pad);
  if (!info || info.missing) return ui.notifications.warn("Soundry: this button's track or playlist no longer exists.");
  const { doc, kind, playing } = info;
  if (kind === "track") {
    if (playing) return doc.parent.stopSound(doc);
    return doc.parent.playSound(doc);
  }
  if (playing) return doc.stopAll();
  return doc.playAll();
}

export class SoundBoard extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "soundry-board",
    classes: ["soundry-board"],
    tag: "section",
    window: { title: "Soundry", icon: "fa-solid fa-table-cells", resizable: true },
    position: { width: 760, height: "auto" }
  };

  static #instance;
  static get instance() { return (this.#instance ??= new this()); }
  static toggle() {
    const app = this.instance;
    if (app.rendered) app.close();
    else app.render({ force: true });
  }

  page = 0;
  #ticker = null;

  async _prepareContext() {
    const board = loadBoard();
    this.page = Math.min(this.page, board.pages.length - 1);
    return { board, mixer: getMixer() };
  }

  async _renderHTML({ board, mixer }) {
    const page = board.pages[this.page];
    const slots = board.columns * board.rows;
    const tabs = board.pages.map((p, i) =>
      `<button type="button" class="soundry-tab ${i === this.page ? "active" : ""}" data-page="${i}">${escape(p.name)}</button>`
    ).join("");
    let pads = "";
    for (let i = 0; i < slots; i++) {
      const pad = page.pads[i];
      const info = resolvePad(pad);
      if (!info) {
        pads += `<div class="soundry-pad empty" data-slot="${i}" title="Drop a track or playlist here"><i class="fa-solid fa-plus"></i></div>`;
        continue;
      }
      if (info.missing) {
        pads += `<div class="soundry-pad missing" data-slot="${i}" draggable="true" title="The track or playlist for this button was deleted. Right-click to remove it.">
          <div class="pad-top"><span class="bus-tag"><i class="fa-solid fa-triangle-exclamation"></i> Missing</span></div>
          <div class="pad-title"><span class="label">${escape(pad.label || "Missing")}</span><span class="sub">Not found</span></div>
        </div>`;
        continue;
      }
      const kindIcon = info.kind === "playlist" ? "fa-list" : "fa-music";
      const color = pad.color || (info.kind === "playlist" ? "#5b7bb3" : "#4f9a85");
      const bus = padBus(info, mixer);
      const label = pad.label || info.defaultLabel;
      pads += `<div class="soundry-pad ${info.playing ? "playing" : ""}" data-slot="${i}" draggable="true" style="--pad-color:${escape(color)}" title="${escape(label)}">
        <div class="pad-top">
          ${bus ? `<span class="bus-tag" style="--bus-color:${escape(bus.color)}"><i class="dot"></i>${escape(bus.name)}</span>` : "<span></span>"}
          <span class="pad-tools">${loopButton(info, i)}<i class="fa-solid ${info.playing ? "fa-stop" : "fa-play"} pad-state"></i></span>
        </div>
        <div class="pad-title">
          <span class="label">${escape(label)}</span>
          <span class="sub"><i class="fa-solid ${kindIcon}"></i>${escape(info.sub ?? "")}</span>
        </div>
        <div class="pad-level-row">
          <input type="range" class="pad-fader" min="0" max="1" step="0.01" value="${toInput(info.level)}" style="--fill:${toInput(info.level) * 100}%" title="Level" data-slot="${i}">
          <span class="pad-level">${pct(info.level)}</span>
        </div>
        <span class="progress"><span class="bar" data-slot="${i}"></span></span>
      </div>`;
    }
    const el = document.createElement("div");
    el.className = "soundry-body";
    el.innerHTML = `
      <nav class="soundry-toolbar">
        <div class="soundry-tabs">${tabs}
          <button type="button" class="soundry-tab add" data-action-add-page title="Add a page"><i class="fa-solid fa-plus"></i></button>
        </div>
        <div class="soundry-actions">
          <button type="button" class="soundry-btn" data-action-open-library title="Find missing files and convert heavy ones"><i class="fa-solid fa-stethoscope"></i> Library</button>
          <button type="button" class="soundry-btn" data-action-open-mixer title="Open the mixer"><i class="fa-solid fa-sliders"></i> Mixer</button>
          <button type="button" class="soundry-btn danger" data-action-stop-all title="Stop every playlist"><i class="fa-solid fa-stop"></i> Stop all</button>
        </div>
      </nav>
      ${moodsBarHTML()}
      <div class="soundry-grid" style="--cols:${board.columns}">${pads}</div>
      <footer class="soundry-hint">Drag from Playlists to add · Click to play or stop · <i class="fa-solid fa-repeat"></i> sets looping · Right-click to edit · Drag to rearrange</footer>`;
    return el;
  }

  _replaceHTML(result, content) {
    content.replaceChildren(result);
  }

  _onRender(context, options) {
    const root = this.element;
    root.querySelectorAll(".soundry-tab[data-page]").forEach(tab => {
      tab.addEventListener("click", () => { this.page = Number(tab.dataset.page); this.render(); });
      tab.addEventListener("contextmenu", ev => { ev.preventDefault(); this.#editPage(Number(tab.dataset.page)); });
    });
    root.querySelector("[data-action-add-page]")?.addEventListener("click", () => this.#addPage());
    activateMoodsBar(root);
    root.querySelector("[data-action-open-library]")?.addEventListener("click", () => LibraryApp.open());
    root.querySelector("[data-action-open-mixer]")?.addEventListener("click", () => MixerApp.toggle());
    root.querySelector("[data-action-stop-all]")?.addEventListener("click", async () => {
      await stopMood();
      for (const p of game.playlists) if (p.playing) p.stopAll();
    });
    root.querySelectorAll(".soundry-pad").forEach(padEl => {
      const slot = Number(padEl.dataset.slot);
      const fader = padEl.querySelector(".pad-fader");
      if (fader) {
        const stop = ev => ev.stopPropagation();
        fader.addEventListener("click", stop);
        fader.addEventListener("contextmenu", stop);
        fader.addEventListener("pointerdown", ev => { ev.stopPropagation(); this.dragging = true; padEl.draggable = false; });
        fader.addEventListener("change", () => { this.dragging = false; padEl.draggable = true; this.render(); });
        fader.addEventListener("input", () => this.#onFader(slot, fader));
      }
      padEl.querySelector(".pad-loop")?.addEventListener("click", ev => {
        ev.stopPropagation();
        const info = resolvePad(loadBoard().pages[this.page].pads[slot]);
        if (info?.doc) cycleLoop(info);
      });
      padEl.addEventListener("click", () => {
        const pad = loadBoard().pages[this.page].pads[slot];
        if (pad) togglePad(pad);
      });
      padEl.addEventListener("contextmenu", ev => { ev.preventDefault(); this.#editPad(slot); });
      padEl.addEventListener("dragstart", ev => {
        const pad = loadBoard().pages[this.page].pads[slot];
        ev.dataTransfer.setData("text/plain", JSON.stringify({ soundryPad: slot, uuid: pad?.uuid }));
      });
      padEl.addEventListener("dragover", ev => { ev.preventDefault(); padEl.classList.add("drop-target"); });
      padEl.addEventListener("dragleave", () => padEl.classList.remove("drop-target"));
      padEl.addEventListener("drop", ev => { ev.preventDefault(); padEl.classList.remove("drop-target"); this.#onDrop(ev, slot); });
    });
    this.#startTicker();
  }

  dragging = false;

  #onFader(slot, fader) {
    const pad = loadBoard().pages[this.page].pads[slot];
    const info = resolvePad(pad);
    if (!info?.doc) return;
    const level = toVolume(fader.value);
    fader.style.setProperty("--fill", `${fader.value * 100}%`);
    fader.closest(".soundry-pad").querySelector(".pad-level").textContent = pct(level);
    if (info.kind === "track") {
      if (info.doc.sound?.playing) info.doc.sound.fade(level, { duration: 60 });
      saveTrackVolume(info.doc, level);
    } else {
      Graph.previewPlaylist(info.doc, level);
      savePlaylistGain(info.doc, level);
    }
  }

  async _onClose(options) {
    clearInterval(this.#ticker);
    this.#ticker = null;
    return super._onClose?.(options);
  }

  /** Update progress bars twice a second without a full re-render. */
  #startTicker() {
    clearInterval(this.#ticker);
    this.#ticker = setInterval(() => {
      if (!this.rendered) return;
      const page = loadBoard().pages[this.page];
      this.element.querySelectorAll(".bar[data-slot]").forEach(bar => {
        const info = resolvePad(page.pads[bar.dataset.slot]);
        const s = info?.sound;
        const pct = (info?.playing && s?.duration) ? Math.min(100, (s.currentTime / s.duration) * 100) : 0;
        bar.style.width = `${pct}%`;
      });
    }, 500);
  }

  async #save(board) {
    await game.settings.set(MODULE_ID, SETTING, board);
    this.render();
  }

  async #onDrop(event, slot) {
    let data;
    try { data = JSON.parse(event.dataTransfer.getData("text/plain")); } catch { return; }
    const board = loadBoard();
    const pads = board.pages[this.page].pads;
    if (data.soundryPad !== undefined) {
      const from = data.soundryPad;
      if (from === slot) return;
      [pads[from], pads[slot]] = [pads[slot], pads[from]];
      for (const k of [from, slot]) if (!pads[k]) delete pads[k];
      return this.#save(board);
    }
    if (!["Playlist", "PlaylistSound"].includes(data.type) || !data.uuid) {
      return ui.notifications.warn("Soundry: drop a playlist or a track from the Playlists sidebar.");
    }
    pads[slot] = { uuid: data.uuid, label: "", color: "" };
    return this.#save(board);
  }

  async #editPad(slot) {
    const board = loadBoard();
    const pad = board.pages[this.page].pads[slot];
    if (!pad) return;
    const info = resolvePad(pad);
    const mixer = getMixer();
    const current = padBus(info, mixer)?.id;
    const busOptions = mixer.busses.map(b => `<option value="${escape(b.id)}" ${b.id === current ? "selected" : ""}>${escape(b.name)}</option>`).join("");
    const content = `
      ${info?.doc ? `<div class="form-group"><label>Bus</label><select name="bus">${busOptions}</select></div>` : ""}
      <div class="form-group"><label>Label</label><input type="text" name="label" value="${escape(pad.label)}" placeholder="${escape(info?.defaultLabel ?? "")}"></div>
      <div class="form-group"><label>Colour</label><input type="color" name="color" value="${escape(pad.color || "#2f5d50")}"></div>`;
    const result = await DialogV2.wait({
      window: { title: "Edit button" },
      content,
      buttons: [
        { action: "save", label: "Save", icon: "fa-solid fa-check", default: true,
          callback: (ev, button) => ({ label: button.form.elements.label.value.trim(), color: button.form.elements.color.value, bus: button.form.elements.bus?.value }) },
        ...(info?.kind === "track" ? [{ action: "loop", label: "Seamless loop", icon: "fa-solid fa-infinity", callback: () => "loop" }] : []),
        { action: "remove", label: "Remove", icon: "fa-solid fa-trash", callback: () => "remove" },
        { action: "cancel", label: "Cancel" }
      ],
      rejectClose: false
    });
    if (!result || result === "cancel") return;
    if (result === "loop") return LoopMaker.open(info.doc);
    if (result === "remove") delete board.pages[this.page].pads[slot];
    else {
      const { bus, ...rest } = result;
      Object.assign(pad, rest);
      if (bus && info?.doc && bus !== current) await info.doc.setFlag(MODULE_ID, "bus", bus);
    }
    return this.#save(board);
  }

  async #addPage() {
    const board = loadBoard();
    board.pages.push({ name: `Page ${board.pages.length + 1}`, pads: {} });
    this.page = board.pages.length - 1;
    return this.#save(board);
  }

  async #editPage(index) {
    const board = loadBoard();
    const page = board.pages[index];
    const result = await DialogV2.wait({
      window: { title: "Edit page" },
      content: `<div class="form-group"><label>Name</label><input type="text" name="name" value="${escape(page.name)}"></div>`,
      buttons: [
        { action: "save", label: "Save", icon: "fa-solid fa-check", default: true,
          callback: (ev, button) => ({ name: button.form.elements.name.value.trim() }) },
        { action: "delete", label: "Delete page", icon: "fa-solid fa-trash", callback: () => "delete" },
        { action: "cancel", label: "Cancel" }
      ],
      rejectClose: false
    });
    if (!result || result === "cancel") return;
    if (result === "delete") {
      if (board.pages.length === 1) return ui.notifications.warn("Soundry: the board needs at least one page.");
      board.pages.splice(index, 1);
      this.page = Math.max(0, index - 1);
    } else if (result.name) page.name = result.name;
    return this.#save(board);
  }
}

export function installBoard() {
  // A button in the Ambient Sound controls, GM only.
  Hooks.on("getSceneControlButtons", controls => {
    if (!game.user.isGM || !controls.sounds) return;
    controls.sounds.tools.soundryBoard = {
      name: "soundryBoard",
      title: "Soundry board",
      icon: "fa-solid fa-table-cells",
      button: true,
      order: 99,
      onChange: () => SoundBoard.toggle()
    };
  });

  // Keep the board in sync with playback changes from any client.
  const refresh = foundry.utils.debounce(() => { const app = SoundBoard.instance; if (app.rendered && !app.dragging) app.render(); }, 100);
  Hooks.on("soundryMixerChanged", refresh);
  Hooks.on("soundryMoodsChanged", refresh);
  for (const hook of ["updatePlaylist", "updatePlaylistSound", "createPlaylistSound", "deletePlaylistSound", "deletePlaylist"]) {
    Hooks.on(hook, refresh);
  }

  // Also add a button to the top of the Playlists sidebar.
  Hooks.on("renderPlaylistDirectory", (app, html) => {
    if (!game.user.isGM) return;
    const root = html instanceof HTMLElement ? html : html[0];
    if (!root || root.querySelector(".soundry-open")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "soundry-open";
    btn.innerHTML = `<i class="fa-solid fa-table-cells"></i> Soundry board`;
    btn.addEventListener("click", () => SoundBoard.toggle());
    const header = root.querySelector(".directory-header") ?? root;
    header.prepend(btn);
  });

  const mod = game.modules.get(MODULE_ID);
  if (mod) mod.api = { ...(mod.api ?? {}), openBoard: () => SoundBoard.instance.render({ force: true }) };
}
