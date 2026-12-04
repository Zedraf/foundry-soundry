/**
 * Soundry moods: one click drops the table into a soundscape.
 *
 * A mood has three lanes (see lanes.js): Music plays one track at a time from
 * its playlists and tracks, Sequential or Shuffle; Ambience plays everything
 * together on a loop; Effects either loop or fire now and then at random.
 * Each lane routes to its mixer bus with its own level.
 *
 * Switching mood fades out everything that isn't part of the new one; anything
 * already playing that belongs to it keeps going. Moods can also switch on
 * automatically when combat starts or ends, or when a scene is activated.
 */
import { MODULE_ID } from "./crossfade.js";
import { LANES, laneHandlers, normalizeMood, expandItem, guessLane, laneOf, invalidateLanes, markSwitch, isSequenced } from "./lanes.js";
import { Graph } from "./mixer.js";

const { DialogV2 } = foundry.applications.api;
const SETTING = "moods";
const DEFAULT = { active: null, list: [] };

const COLORS = ["#4f9a85", "#5b7bb3", "#c0703f", "#a35bb3", "#b34a4f", "#8a9a3f"];

export function registerMoodSettings() {
  game.settings.register(MODULE_ID, SETTING, {
    scope: "world",
    config: false,
    type: Object,
    default: DEFAULT,
    onChange: () => {
      invalidateLanes();
      markSwitch();
      Graph.rerouteAll();
      Graph.applyLevels();
      Hooks.callAll("soundryMoodsChanged");
    }
  });
}

export function getMoods() {
  const data = foundry.utils.deepClone(game.settings.get(MODULE_ID, SETTING) ?? DEFAULT);
  data.list = (data.list ?? []).map(normalizeMood);
  return data;
}

async function saveMoods(data) {
  return game.settings.set(MODULE_ID, SETTING, data);
}

function escape(text) {
  const div = document.createElement("div");
  div.textContent = text ?? "";
  return div.innerHTML;
}

const isController = () => game.users.activeGM?.isSelf ?? false;
const toVolume = x => foundry.audio.AudioHelper.inputToVolume(Number(x));
const toInput = v => foundry.audio.AudioHelper.volumeToInput(Number(v));
const pct = v => `${Math.round(toInput(v) * 100)}%`;
const shuffle = list => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

/* -------------------------------------------- */
/*  Playing tracks without core playlist rules  */
/* -------------------------------------------- */

/** Start or stop many tracks with one update per playlist. Lane tracks never stop their playlist-mates. */
async function setPlaying(starts, stops) {
  const byPlaylist = new Map();
  const add = (ps, playing) => {
    if (!byPlaylist.has(ps.parent)) byPlaylist.set(ps.parent, []);
    byPlaylist.get(ps.parent).push({ _id: ps.id, playing, pausedTime: null });
  };
  for (const ps of stops) add(ps, false);
  for (const ps of starts) add(ps, true);
  for (const [playlist, sounds] of byPlaylist) {
    const changed = new Map(sounds.map(s => [s._id, s.playing]));
    const anyPlaying = playlist.sounds.some(s => changed.has(s.id) ? changed.get(s.id) : s.playing);
    await playlist.update({ playing: anyPlaying, sounds });
  }
}

/* -------------------------------------------- */
/*  Engine (runs on the active GM)              */
/* -------------------------------------------- */

const Engine = {
  moodId: null,
  queue: [],      // PlaylistSound ids for the music lane, in play order
  index: -1,
  timers: new Map(),

  /** Build the music queue; keep a track that is already playing. */
  start(mood) {
    this.stop();
    this.moodId = mood.id;
    const lane = mood.lanes.music;
    const tracks = [];
    for (const item of lane.items) for (const ps of expandItem(item)) if (!tracks.includes(ps)) tracks.push(ps);
    const ordered = lane.order === "shuffle" ? shuffle(tracks) : tracks;
    this.queue = ordered.map(ps => ps.id);
    const playing = ordered.findIndex(ps => ps.playing);
    this.index = playing >= 0 ? playing : 0;
    return { music: ordered[this.index] ?? null };
  },

  stop() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.moodId = null;
    this.queue = [];
    this.index = -1;
  },

  track(id) {
    for (const p of game.playlists) { const ps = p.sounds.get(id); if (ps) return ps; }
    return null;
  },

  /** Hand off from a music track to the next one in the mood's queue. */
  async advance(ps, direction = 1) {
    if (!isController() || !this.queue.length) return;
    const mood = getMoods().list.find(m => m.id === this.moodId);
    if (!mood) return;
    let idx = this.queue.indexOf(ps.id);
    if (idx < 0) idx = this.index;
    let next = (idx + direction + this.queue.length) % this.queue.length;
    // Reshuffle at the end of a shuffled round.
    if (mood.lanes.music.order === "shuffle" && direction === 1 && next === 0 && this.queue.length > 2) {
      const last = this.queue[idx];
      this.queue = shuffle(this.queue);
      if (this.queue[0] === last) this.queue.push(this.queue.shift());
      next = 0;
    }
    this.index = next;
    const nextPs = this.track(this.queue[next]);
    if (!nextPs || nextPs === ps) return;
    await setPlaying([nextPs], ps.playing ? [ps] : []);
  },

  /** Schedule a random one-shot effect. */
  scheduleEffect(item, key) {
    const min = Math.max(1, Number(item.min) || 20);
    const max = Math.max(min, Number(item.max) || min);
    const delay = (min + Math.random() * (max - min)) * 1000;
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => this.fireEffect(item, key), delay));
  },

  async fireEffect(item, key) {
    this.timers.delete(key);
    if (!isController() || getMoods().active !== this.moodId) return;
    const options = expandItem(item);
    if (!options.length) return;
    const ps = options[Math.floor(Math.random() * options.length)];
    if (ps.playing) await setPlaying([], [ps]);
    await setPlaying([ps], []);
  },

  /** A random effect finished: mark it stopped and plan the next one. */
  async effectEnded(ps) {
    if (!isController()) return;
    const owner = laneOf(ps);
    await setPlaying([], [ps]);
    if (!owner || owner.mood.id !== this.moodId || owner.item.mode !== "random") return;
    this.scheduleEffect(owner.item, owner.item.uuid);
  }
};

laneHandlers.advance = (ps, direction) => Engine.advance(ps, direction);
laneHandlers.effectEnded = ps => Engine.effectEnded(ps);

/** Switch to a mood. Only a GM can change what plays. */
export async function applyMood(idOrName) {
  if (!game.user.isGM) return;
  const data = getMoods();
  const mood = data.list.find(m => m.id === idOrName || m.name === idOrName);
  if (!mood) return ui.notifications.warn(`Soundry: no mood called "${idOrName}".`);

  // Make the mood active first, so every client routes and loops its tracks by lane.
  data.active = mood.id;
  await saveMoods(data);

  const { music } = Engine.start(mood);
  const wanted = new Set();
  if (music) wanted.add(music);
  for (const item of mood.lanes.ambience.items) for (const ps of expandItem(item)) wanted.add(ps);
  for (const item of mood.lanes.effects.items) {
    if (item.mode === "random") Engine.scheduleEffect(item, item.uuid);
    else for (const ps of expandItem(item)) wanted.add(ps);
  }

  const stops = [];
  for (const playlist of game.playlists) for (const ps of playlist.sounds) if (ps.playing && !wanted.has(ps)) stops.push(ps);
  const starts = [...wanted].filter(ps => !ps.playing);
  await setPlaying(starts, stops);
}

/** Leave the active mood. With fadeOut, also stop everything it was playing. */
export async function stopMood({ fadeOut = false } = {}) {
  if (!game.user.isGM) return;
  const data = getMoods();
  const mood = data.list.find(m => m.id === data.active);
  Engine.stop();
  data.active = null;
  await saveMoods(data);
  if (!fadeOut || !mood) return;
  const owned = new Set(LANES.flatMap(l => mood.lanes[l.id].items.flatMap(expandItem)));
  await setPlaying([], [...owned].filter(ps => ps.playing));
}

/* -------------------------------------------- */
/*  Editing                                     */
/* -------------------------------------------- */

/** What is playing right now, sorted into lanes. */
export function captureNow() {
  const lanes = { music: { items: [] }, ambience: { items: [] }, effects: { items: [] } };
  for (const playlist of game.playlists) {
    if (!playlist.playing) continue;
    if (isSequenced(playlist)) lanes[guessLane(playlist)].items.push({ uuid: playlist.uuid });
    else for (const ps of playlist.sounds) if (ps.playing) lanes[guessLane(ps)].items.push({ uuid: ps.uuid });
  }
  return lanes;
}

const laneHasItems = lanes => LANES.some(l => lanes[l.id]?.items?.length);

/** Create a mood (from what's playing, if anything) and open it for editing. */
export async function newMood() {
  const data = getMoods();
  const mood = normalizeMood({ id: foundry.utils.randomID(), name: `Mood ${data.list.length + 1}`, color: COLORS[data.list.length % COLORS.length], lanes: captureNow(), trigger: "", scenes: [] });
  data.list.push(mood);
  await saveMoods(data);
  MoodEditor.open(mood.id);
}

/** Change one mood and save. */
async function updateMood(id, change) {
  const data = getMoods();
  const mood = data.list.find(m => m.id === id);
  if (!mood) return;
  change(mood, data);
  await saveMoods(data);
}

/** Add a playlist or track to a mood lane (guessed from its bus when not given). Moves it if it is in another lane. */
export async function addToMood(id, uuid, laneId) {
  const doc = uuid && fromUuidSync(uuid);
  if (!doc || !["Playlist", "PlaylistSound"].includes(doc.documentName)) {
    return ui.notifications.warn("Soundry: drop a playlist or a track onto a mood.");
  }
  const target = laneId ?? guessLane(doc);
  return updateMood(id, mood => {
    let existing = null;
    for (const { id: l } of LANES) {
      const found = mood.lanes[l].items.find(i => i.uuid === uuid);
      if (found) { existing = found; if (l !== target) mood.lanes[l].items = mood.lanes[l].items.filter(i => i !== found); }
    }
    if (!mood.lanes[target].items.some(i => i.uuid === uuid)) {
      mood.lanes[target].items.push(target === "effects" ? { uuid, mode: existing?.mode ?? "loop", min: existing?.min ?? 20, max: existing?.max ?? 60 } : { uuid });
    }
  });
}

export async function removeFromMood(id, uuid) {
  return updateMood(id, mood => { for (const { id: l } of LANES) mood.lanes[l].items = mood.lanes[l].items.filter(i => i.uuid !== uuid); });
}

/** Read a playlist or track uuid from a drag: Foundry's sidebar, a Soundry board button, or a mood lane. */
export function uuidFromDrop(event) {
  try {
    const data = JSON.parse(event.dataTransfer.getData("text/plain"));
    if (["Playlist", "PlaylistSound"].includes(data.type) && data.uuid) return data.uuid;
    if (data.soundryPad !== undefined && data.uuid) return data.uuid;
  } catch { /* not ours */ }
  return null;
}

/** Window for building a mood: drag things into lanes, or tick them in the list. */
export class MoodEditor extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    classes: ["soundry-mood-editor"],
    tag: "section",
    window: { title: "Edit mood", icon: "fa-solid fa-masks-theater", resizable: true },
    position: { width: 780, height: 680 }
  };

  static open(id) {
    const existing = foundry.applications.instances.get(`soundry-mood-${id}`);
    if (existing) return existing.render({ force: true });
    return new this({ id: `soundry-mood-${id}`, moodId: id }).render({ force: true });
  }

  constructor(options) {
    super(options);
    this.moodId = options.moodId;
    this.expanded = new Set();
    this.filter = "";
    this.dragging = false;
  }

  get mood() { return getMoods().list.find(m => m.id === this.moodId); }

  get title() { return `Mood: ${this.mood?.name ?? ""}`; }

  async _prepareContext() { return {}; }

  #itemHTML(item, laneId) {
    const doc = fromUuidSync(item.uuid);
    const kind = doc?.documentName === "Playlist" ? "playlist" : "track";
    const name = doc ? doc.name : "Missing";
    const sub = !doc ? "Deleted" : kind === "playlist" ? `Whole playlist · ${doc.sounds.size} tracks` : doc.parent.name;
    const effect = laneId === "effects" ? `
      <div class="me-fx">
        <button type="button" class="me-mode ${item.mode === "random" ? "" : "on"}" data-mode="loop" data-uuid="${escape(item.uuid)}" title="Play continuously"><i class="fa-solid fa-repeat"></i> Loop</button>
        <button type="button" class="me-mode ${item.mode === "random" ? "on" : ""}" data-mode="random" data-uuid="${escape(item.uuid)}" title="Play once, now and then"><i class="fa-solid fa-shuffle"></i> Random</button>
        ${item.mode === "random" ? `<span class="me-gap">every <input type="number" min="1" step="1" data-min="${escape(item.uuid)}" value="${item.min}">–<input type="number" min="1" step="1" data-max="${escape(item.uuid)}" value="${item.max}"> s</span>` : ""}
      </div>` : "";
    return `<li class="me-item ${doc ? "" : "missing"}" draggable="true" data-drag="${escape(item.uuid)}">
      <div class="me-item-main">
        <i class="fa-solid ${kind === "playlist" ? "fa-list" : "fa-music"}"></i>
        <span class="me-name">${escape(name)}<small>${escape(sub)}</small></span>
        <button type="button" class="me-remove" data-remove="${escape(item.uuid)}" title="Take out of this mood"><i class="fa-solid fa-xmark"></i></button>
      </div>${effect}
    </li>`;
  }

  async _renderHTML() {
    const mood = this.mood;
    const el = document.createElement("div");
    el.className = "soundry-body";
    if (!mood) { el.innerHTML = `<p class="soundry-hint">This mood was deleted.</p>`; return el; }
    const included = new Set(LANES.flatMap(l => mood.lanes[l.id].items.map(i => i.uuid)));

    const hints = {
      music: "One track at a time, crossfaded. Add playlists or tracks.",
      ambience: "Everything here plays together and loops.",
      effects: "Each effect loops, or plays now and then at random."
    };
    const lanes = LANES.map(l => {
      const lane = mood.lanes[l.id];
      const order = l.id === "music" ? `
        <select class="me-order" title="Play order">
          <option value="sequential" ${lane.order === "sequential" ? "selected" : ""}>In order</option>
          <option value="shuffle" ${lane.order === "shuffle" ? "selected" : ""}>Shuffle</option>
        </select>` : "";
      return `<section class="me-lane" data-lane="${l.id}">
        <header>
          <span class="me-lane-name"><i class="fa-solid ${l.icon}"></i> ${l.name}</span>
          ${order}
          <span class="me-lane-level"><input type="range" class="me-fader" min="0" max="1" step="0.01" value="${toInput(lane.level)}" style="--fill:${toInput(lane.level) * 100}%" data-lane-level="${l.id}" title="${l.name} level in this mood"><em>${pct(lane.level)}</em></span>
        </header>
        <ul class="me-items">${lane.items.map(i => this.#itemHTML(i, l.id)).join("") || `<li class="me-empty">${hints[l.id]} Drag here.</li>`}</ul>
      </section>`;
    }).join("");

    const library = game.playlists.contents.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)).map(p => {
      const open = this.expanded.has(p.id);
      const tracks = p.sounds.contents.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)).map(ps => `
        <li class="me-track" data-name="${escape(ps.name.toLowerCase())}" draggable="true" data-drag="${escape(ps.uuid)}">
          <label><input type="checkbox" data-uuid="${escape(ps.uuid)}" ${included.has(ps.uuid) ? "checked" : ""}> ${escape(ps.name)}</label>
        </li>`).join("");
      return `<li class="me-playlist ${open ? "open" : ""}" data-playlist="${p.id}" data-name="${escape(p.name.toLowerCase())}">
        <div class="me-row" draggable="true" data-drag="${escape(p.uuid)}">
          <button type="button" class="me-caret" data-toggle="${p.id}" title="Show tracks"><i class="fa-solid fa-chevron-right"></i></button>
          <label><input type="checkbox" data-uuid="${escape(p.uuid)}" ${included.has(p.uuid) ? "checked" : ""}> <b>${escape(p.name)}</b></label>
          <small>${p.sounds.size}</small>
        </div>
        <ul class="me-tracks">${tracks}</ul>
      </li>`;
    }).join("");

    const triggers = [["", "Only when I click it"], ["combatStart", "When combat starts"], ["combatEnd", "When combat ends"]];
    const scenes = game.scenes.contents.map(s => `<label class="soundry-check"><input type="checkbox" data-scene="${s.id}" ${mood.scenes?.includes(s.id) ? "checked" : ""}> ${escape(s.name)}</label>`).join("");

    el.innerHTML = `
      <div class="me-head">
        <input type="color" class="me-color" value="${escape(mood.color)}" title="Colour">
        <input type="text" class="me-title" value="${escape(mood.name)}" placeholder="Mood name">
        <button type="button" class="soundry-btn" data-action-capture title="Replace the lanes with whatever is playing right now"><i class="fa-solid fa-camera"></i> Use what's playing</button>
        <button type="button" class="soundry-btn" data-action-play title="Switch to this mood now"><i class="fa-solid fa-play"></i> Play</button>
        <button type="button" class="soundry-btn danger" data-action-delete title="Delete this mood"><i class="fa-solid fa-trash"></i></button>
      </div>
      <div class="me-cols">
        <div class="me-lanes">${lanes}</div>
        <section class="me-panel">
          <header><span class="soundry-heading">Playlists</span>
            <input type="search" class="me-filter" placeholder="Find a track…" value="${escape(this.filter)}"></header>
          <ul class="me-library">${library}</ul>
          <footer class="soundry-hint">Drag into a lane, or tick to add to the lane that matches its bus.</footer>
        </section>
      </div>
      <div class="me-auto">
        <label class="me-auto-row"><span>Play automatically</span>
          <select class="me-trigger">${triggers.map(([v, l]) => `<option value="${v}" ${mood.trigger === v ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        ${scenes ? `<details class="me-scenes" ${mood.scenes?.length ? "open" : ""}><summary>Also play when these scenes are activated${mood.scenes?.length ? ` (${mood.scenes.length})` : ""}</summary><div class="soundry-scenes">${scenes}</div></details>` : ""}
      </div>`;
    return el;
  }

  _replaceHTML(result, content) {
    const scroll = content.querySelector(".me-library")?.scrollTop ?? 0;
    const lanesScroll = content.querySelector(".me-lanes")?.scrollTop ?? 0;
    content.replaceChildren(result);
    const lib = content.querySelector(".me-library");
    if (lib) lib.scrollTop = scroll;
    const lanes = content.querySelector(".me-lanes");
    if (lanes) lanes.scrollTop = lanesScroll;
  }

  _onRender() {
    const root = this.element;
    const id = this.moodId;
    if (!this.mood) return;
    this.#applyFilter();

    root.querySelector(".me-title").addEventListener("change", ev => updateMood(id, m => { m.name = ev.target.value.trim() || m.name; }));
    root.querySelector(".me-color").addEventListener("change", ev => updateMood(id, m => { m.color = ev.target.value; }));
    root.querySelector(".me-trigger").addEventListener("change", ev => updateMood(id, (m, data) => {
      if (ev.target.value) for (const other of data.list) if (other !== m && other.trigger === ev.target.value) other.trigger = "";
      m.trigger = ev.target.value;
    }));
    root.querySelectorAll("[data-scene]").forEach(box => box.addEventListener("change", () => updateMood(id, m => {
      m.scenes = [...root.querySelectorAll("[data-scene]:checked")].map(b => b.dataset.scene);
    })));
    root.querySelector(".me-order")?.addEventListener("change", ev => updateMood(id, m => { m.lanes.music.order = ev.target.value; }));
    root.querySelector("[data-action-play]").addEventListener("click", () => applyMood(id));
    root.querySelector("[data-action-delete]").addEventListener("click", async () => {
      const ok = await DialogV2.confirm({ window: { title: "Delete mood" }, content: `<p>Delete the mood "${escape(this.mood.name)}"?</p>`, rejectClose: false });
      if (!ok) return;
      await updateMood(id, (m, data) => { data.list = data.list.filter(x => x.id !== id); if (data.active === id) data.active = null; });
      this.close();
    });
    root.querySelector("[data-action-capture]").addEventListener("click", () => {
      const lanes = captureNow();
      if (!laneHasItems(lanes)) return ui.notifications.info("Soundry: nothing is playing right now.");
      updateMood(id, m => { for (const { id: l } of LANES) m.lanes[l].items = lanes[l].items; Object.assign(m, normalizeMood(m)); });
    });
    root.querySelectorAll("[data-remove]").forEach(b => b.addEventListener("click", () => removeFromMood(id, b.dataset.remove)));

    // Effects: loop or random, and the random gap.
    root.querySelectorAll("[data-mode]").forEach(b => b.addEventListener("click", () => updateMood(id, m => {
      const item = m.lanes.effects.items.find(i => i.uuid === b.dataset.uuid);
      if (item) item.mode = b.dataset.mode;
    })));
    const setGap = (attr, key) => root.querySelectorAll(`[data-${attr}]`).forEach(input => input.addEventListener("change", () => updateMood(id, m => {
      const item = m.lanes.effects.items.find(i => i.uuid === input.dataset[attr]);
      if (!item) return;
      item[key] = Math.max(1, Number(input.value) || 1);
      if (item.max < item.min) item.max = item.min;
    })));
    setGap("min", "min");
    setGap("max", "max");

    // Lane levels: hear the change at once, save it when the fader is released.
    root.querySelectorAll("[data-lane-level]").forEach(fader => {
      const laneId = fader.dataset.laneLevel;
      fader.addEventListener("pointerdown", () => { this.dragging = true; });
      fader.addEventListener("input", () => {
        const level = toVolume(fader.value);
        fader.style.setProperty("--fill", `${fader.value * 100}%`);
        fader.nextElementSibling.textContent = pct(level);
        if (getMoods().active === id) Graph.previewLane(laneId, level);
      });
      fader.addEventListener("change", () => {
        this.dragging = false;
        updateMood(id, m => { m.lanes[laneId].level = toVolume(fader.value); });
      });
    });

    root.querySelectorAll(".me-library input[data-uuid]").forEach(box => box.addEventListener("change", () => {
      if (box.checked) addToMood(id, box.dataset.uuid);
      else removeFromMood(id, box.dataset.uuid);
    }));
    root.querySelectorAll("[data-toggle]").forEach(b => b.addEventListener("click", () => {
      const pid = b.dataset.toggle;
      if (this.expanded.has(pid)) this.expanded.delete(pid); else this.expanded.add(pid);
      b.closest(".me-playlist").classList.toggle("open", this.expanded.has(pid));
    }));
    root.querySelector(".me-filter").addEventListener("input", ev => { this.filter = ev.target.value; this.#applyFilter(); });

    // Drag from the list, or between lanes.
    root.querySelectorAll("[data-drag]").forEach(row => row.addEventListener("dragstart", ev => {
      ev.stopPropagation();
      const doc = fromUuidSync(row.dataset.drag);
      ev.dataTransfer.setData("text/plain", JSON.stringify({ type: doc?.documentName, uuid: row.dataset.drag }));
    }));
    root.querySelectorAll(".me-lane").forEach(zone => {
      zone.addEventListener("dragover", ev => { ev.preventDefault(); zone.classList.add("drop-target"); });
      zone.addEventListener("dragleave", ev => { if (!zone.contains(ev.relatedTarget)) zone.classList.remove("drop-target"); });
      zone.addEventListener("drop", ev => {
        ev.preventDefault();
        zone.classList.remove("drop-target");
        const uuid = uuidFromDrop(ev);
        if (uuid) addToMood(id, uuid, zone.dataset.lane);
      });
    });
  }

  /** Show playlists and tracks whose names match the search box. */
  #applyFilter() {
    const q = this.filter.trim().toLowerCase();
    this.element.querySelectorAll(".me-playlist").forEach(p => {
      if (!q) {
        p.hidden = false;
        p.classList.toggle("open", this.expanded.has(p.dataset.playlist));
        p.querySelectorAll(".me-track").forEach(t => { t.hidden = false; });
        return;
      }
      const nameHit = p.dataset.name.includes(q);
      let trackHits = 0;
      p.querySelectorAll(".me-track").forEach(t => {
        const hit = nameHit || t.dataset.name.includes(q);
        t.hidden = !hit;
        if (t.dataset.name.includes(q)) trackHits++;
      });
      p.hidden = !nameHit && !trackHits;
      p.classList.toggle("open", trackHits > 0 || this.expanded.has(p.dataset.playlist));
    });
  }
}

/* -------------------------------------------- */
/*  Board row                                   */
/* -------------------------------------------- */

/** HTML for the moods row on the board. */
export function moodsBarHTML() {
  const { active, list } = getMoods();
  const label = { combatStart: "combat starts", combatEnd: "combat ends" };
  const chips = list.map(m => {
    const auto = [label[m.trigger], m.scenes?.length ? `${m.scenes.length} scene${m.scenes.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
    return `<button type="button" class="soundry-mood ${m.id === active ? "active" : ""}" data-mood="${m.id}" style="--mood-color:${escape(m.color)}"
      title="${escape(m.name)}${auto ? ` · also plays when: ${escape(auto)}` : ""} · Click to ${m.id === active ? "stop" : "play"} · Right-click to edit · Drop a playlist or track here to add it">
      <i class="dot"></i>${escape(m.name)}${auto ? ` <i class="fa-solid fa-bolt auto"></i>` : ""}</button>`;
  }).join("");
  return `<div class="soundry-moods">
    <span class="soundry-heading">Moods</span>
    ${chips || `<span class="soundry-moods-empty">A mood sets music, ambience and effects in one click.</span>`}
    <button type="button" class="soundry-mood add" data-mood-add title="Make a new mood (starting with whatever is playing now)"><i class="fa-solid fa-plus"></i> New mood</button>
  </div>`;
}

export function activateMoodsBar(root) {
  root.querySelectorAll("[data-mood]").forEach(chip => {
    chip.addEventListener("click", () => {
      if (chip.classList.contains("active")) return stopMood({ fadeOut: true });
      applyMood(chip.dataset.mood);
    });
    chip.addEventListener("contextmenu", ev => { ev.preventDefault(); MoodEditor.open(chip.dataset.mood); });
    chip.addEventListener("dragover", ev => { ev.preventDefault(); chip.classList.add("drop-target"); });
    chip.addEventListener("dragleave", () => chip.classList.remove("drop-target"));
    chip.addEventListener("drop", async ev => {
      ev.preventDefault();
      ev.stopPropagation();
      chip.classList.remove("drop-target");
      const uuid = uuidFromDrop(ev);
      if (!uuid) return;
      const lane = guessLane(fromUuidSync(uuid));
      await addToMood(chip.dataset.mood, uuid, lane);
      const mood = getMoods().list.find(m => m.id === chip.dataset.mood);
      ui.notifications.info(`Soundry: added ${fromUuidSync(uuid)?.name} to ${mood?.name} (${LANES.find(l => l.id === lane).name}).`);
    });
  });
  root.querySelector("[data-mood-add]")?.addEventListener("click", () => newMood());
}

function moodFor(trigger) {
  return getMoods().list.find(m => m.trigger === trigger);
}

export function installMoods() {
  const refreshEditors = () => {
    for (const app of foundry.applications.instances.values()) if (app instanceof MoodEditor && app.rendered && !app.dragging) app.render();
  };
  Hooks.on("soundryMoodsChanged", refreshEditors);
  const changed = foundry.utils.debounce(() => { invalidateLanes(); refreshEditors(); }, 200);
  for (const hook of ["createPlaylist", "deletePlaylist", "createPlaylistSound", "deletePlaylistSound"]) Hooks.on(hook, changed);

  // After a reload the active GM picks the running mood back up (queue and random effects).
  Hooks.once("ready", () => {
    if (!isController()) return;
    const data = getMoods();
    const mood = data.list.find(m => m.id === data.active);
    if (!mood) return;
    Engine.start(mood);
    for (const item of mood.lanes.effects.items) if (item.mode === "random") Engine.scheduleEffect(item, item.uuid);
  });

  Hooks.on("combatStart", () => {
    if (!game.user.isGM) return;
    const mood = moodFor("combatStart");
    if (mood) applyMood(mood.id);
  });
  Hooks.on("deleteCombat", combat => {
    if (!isController() || !combat.started) return;
    const mood = moodFor("combatEnd");
    if (mood) applyMood(mood.id);
  });
  Hooks.on("updateScene", (scene, changes) => {
    if (!isController() || changes.active !== true) return;
    const mood = getMoods().list.find(m => m.scenes?.includes(scene.id));
    if (mood) applyMood(mood.id);
  });

  const mod = game.modules.get(MODULE_ID);
  if (mod) mod.api = { ...(mod.api ?? {}), applyMood, stopMood, getMoods, editMood: id => MoodEditor.open(id), addToMood };
}
