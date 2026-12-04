/**
 * Soundry mixer: busses, master and a per-user output matrix.
 *
 * Every client builds the same Web Audio graph inside each Foundry audio
 * context (music, environment, interface):
 *
 *   track gain -> playlist gain -> bus gain -> master gain -> Foundry channel gain -> speakers
 *
 * Bus and master levels are shared. The matrix holds one extra level per
 * bus (and for master) per user, so each person's browser applies its own
 * column. The GM edits everything; players only hear the result.
 */
import { MODULE_ID } from "./crossfade.js";

const { ApplicationV2, DialogV2 } = foundry.applications.api;
const SETTING = "mixer";
const MASTER = "__master";

const DEFAULT_MIXER = {
  master: 1,
  busses: [
    { id: "music", name: "Music", level: 1, muted: false, color: "#3b82f6" },
    { id: "ambience", name: "Ambience", level: 1, muted: false, color: "#10b981" },
    { id: "sfx", name: "Effects", level: 1, muted: false, color: "#f59e0b" }
  ],
  matrix: {}
};

/* -------------------------------------------- */
/*  Helpers                                     */
/* -------------------------------------------- */

const toVolume = x => foundry.audio.AudioHelper.inputToVolume(Number(x));
const toInput = v => foundry.audio.AudioHelper.volumeToInput(Number(v));
const pct = v => `${Math.round(toInput(v) * 100)}%`;

function escape(text) {
  const div = document.createElement("div");
  div.textContent = text ?? "";
  return div.innerHTML;
}

/** Run fn at most once per `ms`, always delivering the latest arguments. */
function throttle(fn, ms) {
  let timer = null, last = null;
  return (...args) => {
    last = args;
    if (timer) return;
    timer = setTimeout(() => { timer = null; fn(...last); }, ms);
  };
}

export function getMixer() {
  const m = foundry.utils.deepClone(game.settings.get(MODULE_ID, SETTING) ?? DEFAULT_MIXER);
  m.master ??= 1;
  m.matrix ??= {};
  if (!m.busses?.length) m.busses = foundry.utils.deepClone(DEFAULT_MIXER.busses);
  return m;
}

const saveMixer = throttle(m => game.settings.set(MODULE_ID, SETTING, m), 150);

/** Level of a matrix cell: row is a bus id or MASTER, column is a user id. */
export function cell(mixer, row, userId) {
  const v = mixer.matrix?.[row]?.[userId];
  return Number.isFinite(v) ? v : 1;
}

/** Which bus a PlaylistSound plays through. */
export function busOf(ps, mixer = getMixer()) {
  const ids = new Set(mixer.busses.map(b => b.id));
  const own = ps.getFlag?.(MODULE_ID, "bus");
  if (own && ids.has(own)) return own;
  const inherited = ps.parent?.getFlag?.(MODULE_ID, "bus");
  if (inherited && ids.has(inherited)) return inherited;
  const channel = ps.channel || ps.parent?.channel;
  const guess = channel === "environment" ? "ambience" : channel === "interface" ? "sfx" : "music";
  return ids.has(guess) ? guess : mixer.busses[0].id;
}

/** Playlist-level gain set by a playlist button's fader. */
export function playlistGain(playlist) {
  const g = playlist?.getFlag?.(MODULE_ID, "gain");
  return Number.isFinite(g) ? g : 1;
}

/* -------------------------------------------- */
/*  Audio graph (runs on every client)          */
/* -------------------------------------------- */

export class Graph {
  /** @type {Map<AudioContext, {master: GainNode, busses: Map<string, GainNode>, playlists: Map<string, GainNode>}>} */
  static contexts = new Map();

  static #set(node, value) {
    const ctx = node.context;
    node.gain.cancelScheduledValues(ctx.currentTime);
    node.gain.setTargetAtTime(value, ctx.currentTime, 0.03);
  }

  static #graph(ctx) {
    let g = this.contexts.get(ctx);
    if (!g) {
      const master = ctx.createGain();
      master.connect(ctx.gainNode ?? ctx.destination);
      g = { master, busses: new Map(), playlists: new Map() };
      this.contexts.set(ctx, g);
    }
    return g;
  }

  static #bus(ctx, busId) {
    const g = this.#graph(ctx);
    let node = g.busses.get(busId);
    if (!node) {
      node = ctx.createGain();
      node.connect(g.master);
      g.busses.set(busId, node);
    }
    return node;
  }

  static #playlistNode(ctx, playlist, busId) {
    const g = this.#graph(ctx);
    const key = `${playlist?.id ?? "none"}:${busId}`;
    let node = g.playlists.get(key);
    if (!node) {
      node = ctx.createGain();
      node.connect(this.#bus(ctx, busId));
      g.playlists.set(key, node);
    }
    return node;
  }

  /** The node a PlaylistSound's own gain should feed. */
  static destinationFor(ps) {
    const ctx = ps.context;
    if (!ctx) return null;
    const node = this.#playlistNode(ctx, ps.parent, busOf(ps));
    this.applyLevels();
    return node;
  }

  /** Point an existing Sound at the right bus, reconnecting it if it is already playing. */
  static route(ps) {
    const sound = ps.sound;
    if (!sound) return;
    const dest = this.destinationFor(ps);
    if (!dest || sound.destination === dest) return;
    sound.destination = dest;
    if (sound.gainNode) {
      try { sound.gainNode.disconnect(); } catch { /* not connected yet */ }
      sound.gainNode.connect(dest);
    }
  }

  static rerouteAll() {
    for (const playlist of game.playlists) for (const ps of playlist.sounds) if (ps.sound) this.route(ps);
  }

  /** Push current levels into every node for this user. */
  static applyLevels() {
    const mixer = getMixer();
    const me = game.user.id;
    const busById = new Map(mixer.busses.map(b => [b.id, b]));
    for (const g of this.contexts.values()) {
      this.#set(g.master, mixer.master * cell(mixer, MASTER, me));
      for (const [id, node] of g.busses) {
        const bus = busById.get(id);
        this.#set(node, bus && !bus.muted ? bus.level * cell(mixer, id, me) : 0);
      }
      for (const [key, node] of g.playlists) {
        const playlist = game.playlists.get(key.split(":")[0]);
        this.#set(node, playlistGain(playlist));
      }
    }
  }

  /** Immediate local preview while a fader is dragged, before the shared save lands. */
  static previewPlaylist(playlist, gain) {
    for (const g of this.contexts.values()) {
      for (const [key, node] of g.playlists) if (key.startsWith(`${playlist.id}:`)) this.#set(node, gain);
    }
  }
}

/* -------------------------------------------- */
/*  Mixer window (GM)                           */
/* -------------------------------------------- */

export class MixerApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "soundry-mixer",
    classes: ["soundry-mixer"],
    tag: "section",
    window: { title: "Soundry mixer", icon: "fa-solid fa-sliders", resizable: true },
    position: { width: 820, height: "auto" }
  };

  static #instance;
  static get instance() { return (this.#instance ??= new this()); }
  static toggle() {
    const app = this.instance;
    if (app.rendered) app.close();
    else app.render({ force: true });
  }
  static refresh() {
    const app = this.#instance;
    if (app?.rendered && !app.dragging) app.render();
  }

  dragging = false;

  async _prepareContext() {
    return { mixer: getMixer(), users: game.users.contents.sort((a, b) => (b.isGM - a.isGM) || a.name.localeCompare(b.name)) };
  }

  async _renderHTML({ mixer, users }) {
    const strip = (id, name, level, color, muted, isMaster = false) => `
      <div class="soundry-strip ${isMaster ? "master" : ""} ${muted ? "muted" : ""}" data-bus="${id}" style="--bus-color:${escape(color)}">
        <div class="strip-name" title="${isMaster ? "" : "Right-click to rename, recolour or delete"}">${escape(name)}</div>
        <div class="strip-value">${pct(level)}</div>
        <input type="range" class="strip-fader" min="0" max="1" step="0.01" value="${toInput(level)}" data-bus="${id}">
        ${isMaster ? "" : `<button type="button" class="strip-mute" data-bus="${id}" title="Mute">${muted ? "Muted" : "Mute"}</button>`}
      </div>`;
    const strips = mixer.busses.map(b => strip(b.id, b.name, b.level, b.color, b.muted)).join("")
      + strip(MASTER, "Master", mixer.master, "#e5e7eb", false, true);

    const head = users.map(u => `<th title="${u.active ? "Online" : "Offline"}"><span class="dot ${u.active ? "on" : ""}"></span>${escape(u.name)}${u.isGM ? ' <span class="role">Host</span>' : ""}</th>`).join("");
    const rows = [...mixer.busses.map(b => ({ id: b.id, name: b.name, color: b.color })), { id: MASTER, name: "Master", color: "#e5e7eb" }]
      .map(r => `<tr><th style="--bus-color:${escape(r.color)}"><span class="chip"></span>${escape(r.name)}</th>${users.map(u => {
        const v = cell(mixer, r.id, u.id);
        return `<td><input type="range" class="matrix-fader" min="0" max="1" step="0.01" value="${toInput(v)}" data-row="${r.id}" data-user="${u.id}"><span class="matrix-value">${pct(v)}</span></td>`;
      }).join("")}</tr>`).join("");

    const el = document.createElement("div");
    el.className = "soundry-mixer-body";
    el.innerHTML = `
      <div class="soundry-strips">${strips}
        <button type="button" class="soundry-add-bus" title="Add a bus"><i class="fa-solid fa-plus"></i><span>Bus</span></button>
      </div>
      <h3 class="soundry-section">Output matrix <span>How loud each bus is for each person. Everyone's own volume sliders still apply after this.</span></h3>
      <div class="soundry-matrix-wrap"><table class="soundry-matrix"><thead><tr><th></th>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
    return el;
  }

  _replaceHTML(result, content) { content.replaceChildren(result); }

  _onRender() {
    const root = this.element;
    const startDrag = () => { this.dragging = true; };
    const endDrag = () => { this.dragging = false; };

    root.querySelectorAll(".strip-fader").forEach(input => {
      input.addEventListener("pointerdown", startDrag);
      input.addEventListener("change", endDrag);
      input.addEventListener("input", () => {
        const level = toVolume(input.value);
        input.closest(".soundry-strip").querySelector(".strip-value").textContent = pct(level);
        const m = getMixer();
        if (input.dataset.bus === MASTER) m.master = level;
        else { const b = m.busses.find(x => x.id === input.dataset.bus); if (b) b.level = level; }
        saveMixer(m);
      });
    });

    root.querySelectorAll(".strip-mute").forEach(btn => btn.addEventListener("click", () => {
      const m = getMixer();
      const b = m.busses.find(x => x.id === btn.dataset.bus);
      if (b) b.muted = !b.muted;
      game.settings.set(MODULE_ID, SETTING, m);
    }));

    root.querySelectorAll(".soundry-strip:not(.master)").forEach(s => s.addEventListener("contextmenu", ev => {
      ev.preventDefault();
      this.#editBus(s.dataset.bus);
    }));

    root.querySelector(".soundry-add-bus")?.addEventListener("click", () => this.#addBus());

    root.querySelectorAll(".matrix-fader").forEach(input => {
      input.addEventListener("pointerdown", startDrag);
      input.addEventListener("change", endDrag);
      input.addEventListener("input", () => {
        const level = toVolume(input.value);
        input.nextElementSibling.textContent = pct(level);
        const m = getMixer();
        (m.matrix[input.dataset.row] ??= {})[input.dataset.user] = level;
        saveMixer(m);
      });
    });
  }

  async #addBus() {
    const m = getMixer();
    const n = m.busses.length + 1;
    m.busses.push({ id: foundry.utils.randomID(8), name: `Bus ${n}`, level: 1, muted: false, color: "#8b5cf6" });
    await game.settings.set(MODULE_ID, SETTING, m);
  }

  async #editBus(id) {
    const m = getMixer();
    const bus = m.busses.find(b => b.id === id);
    if (!bus) return;
    const result = await DialogV2.wait({
      window: { title: "Edit bus" },
      content: `
        <div class="form-group"><label>Name</label><input type="text" name="name" value="${escape(bus.name)}"></div>
        <div class="form-group"><label>Colour</label><input type="color" name="color" value="${escape(bus.color)}"></div>`,
      buttons: [
        { action: "save", label: "Save", icon: "fa-solid fa-check", default: true,
          callback: (ev, button) => ({ name: button.form.elements.name.value.trim(), color: button.form.elements.color.value }) },
        { action: "delete", label: "Delete bus", icon: "fa-solid fa-trash", callback: () => "delete" },
        { action: "cancel", label: "Cancel" }
      ],
      rejectClose: false
    });
    if (!result || result === "cancel") return;
    if (result === "delete") {
      if (m.busses.length === 1) return ui.notifications.warn("Soundry: the mixer needs at least one bus.");
      m.busses = m.busses.filter(b => b.id !== id);
      delete m.matrix[id];
    } else {
      if (result.name) bus.name = result.name;
      bus.color = result.color;
    }
    await game.settings.set(MODULE_ID, SETTING, m);
  }
}

/* -------------------------------------------- */
/*  Install                                     */
/* -------------------------------------------- */

export function registerMixerSettings() {
  game.settings.register(MODULE_ID, SETTING, {
    scope: "world",
    config: false,
    type: Object,
    default: DEFAULT_MIXER,
    onChange: () => {
      Graph.rerouteAll();
      Graph.applyLevels();
      MixerApp.refresh();
      Hooks.callAll("soundryMixerChanged");
    }
  });
  game.keybindings.register(MODULE_ID, "toggleMixer", {
    name: "Open or close the Soundry mixer",
    editable: [],
    restricted: true,
    onDown: () => { MixerApp.toggle(); return true; }
  });
}

export function installMixer() {
  const proto = CONFIG.PlaylistSound.documentClass.prototype;
  const original = proto._createSound;
  const createSound = function (...args) {
    const sound = original.apply(this, args);
    if (sound) {
      const dest = Graph.destinationFor(this);
      if (dest) sound.destination = dest;
    }
    return sound;
  };
  if (globalThis.libWrapper) {
    libWrapper.register(MODULE_ID, "CONFIG.PlaylistSound.documentClass.prototype._createSound", function (wrapped, ...args) {
      const sound = wrapped(...args);
      if (sound) {
        const dest = Graph.destinationFor(this);
        if (dest) sound.destination = dest;
      }
      return sound;
    }, "WRAPPER");
  } else {
    proto._createSound = createSound;
  }

  // Bus or gain flags changed on a playlist or track: reroute and relevel.
  const onDocChange = (doc, change) => {
    if (!foundry.utils.hasProperty(change, `flags.${MODULE_ID}`) && !foundry.utils.hasProperty(change, `flags.-=${MODULE_ID}`)) return;
    Graph.rerouteAll();
    Graph.applyLevels();
  };
  Hooks.on("updatePlaylist", onDocChange);
  Hooks.on("updatePlaylistSound", onDocChange);
  Hooks.on("updateUser", (user, change) => { if ("active" in change) MixerApp.refresh(); });
  Hooks.on("userConnected", () => MixerApp.refresh());

  Hooks.on("getSceneControlButtons", controls => {
    if (!game.user.isGM || !controls.sounds) return;
    controls.sounds.tools.soundryMixer = {
      name: "soundryMixer", title: "Soundry mixer", icon: "fa-solid fa-sliders",
      button: true, order: 100, onChange: () => MixerApp.toggle()
    };
  });

  const mod = game.modules.get(MODULE_ID);
  if (mod) mod.api = { ...(mod.api ?? {}), openMixer: () => MixerApp.instance.render({ force: true }), graph: Graph, getMixer };
}

/* -------------------------------------------- */
/*  Used by the board's button faders           */
/* -------------------------------------------- */

export const BoardMixing = { toVolume, toInput, pct, throttle, busOf, playlistGain };
