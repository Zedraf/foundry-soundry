/**
 * Soundry moods: a saved set of playlists and tracks that play together.
 * One click switches to a mood: everything else fades out, the mood's audio
 * starts, and anything already playing that belongs to the mood keeps going.
 * A mood can also switch on automatically when combat starts or ends, or when
 * a scene is activated.
 */
import { MODULE_ID } from "./crossfade.js";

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
    onChange: () => Hooks.callAll("soundryMoodsChanged")
  });
}

export function getMoods() {
  const data = foundry.utils.deepClone(game.settings.get(MODULE_ID, SETTING) ?? DEFAULT);
  data.list ??= [];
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

/** What is playing right now, as mood items: whole playlists where they advance, single tracks otherwise. */
export function captureNow() {
  const sequenced = [CONST.PLAYLIST_MODES.SEQUENTIAL, CONST.PLAYLIST_MODES.SHUFFLE];
  const items = [];
  for (const playlist of game.playlists) {
    if (!playlist.playing) continue;
    if (sequenced.includes(playlist.mode)) items.push({ uuid: playlist.uuid });
    else for (const ps of playlist.sounds) if (ps.playing) items.push({ uuid: ps.uuid });
  }
  return items;
}

function describe(items) {
  return items.map(i => fromUuidSync(i.uuid)).filter(Boolean)
    .map(d => d.documentName === "Playlist" ? d.name : `${d.parent.name} › ${d.name}`);
}

/** Switch to a mood. Only a GM can change what plays. */
export async function applyMood(idOrName) {
  if (!game.user.isGM) return;
  const data = getMoods();
  const mood = data.list.find(m => m.id === idOrName || m.name === idOrName);
  if (!mood) return ui.notifications.warn(`Soundry: no mood called "${idOrName}".`);

  const docs = mood.items.map(i => fromUuidSync(i.uuid)).filter(Boolean);
  const playlists = new Set(docs.filter(d => d.documentName === "Playlist"));
  const tracks = new Set(docs.filter(d => d.documentName === "PlaylistSound"));

  // Fade out everything that isn't part of the mood.
  for (const playlist of game.playlists) {
    if (!playlist.playing || playlists.has(playlist)) continue;
    const keep = playlist.sounds.filter(s => s.playing && tracks.has(s));
    if (!keep.length) await playlist.stopAll();
    else for (const s of playlist.sounds) if (s.playing && !tracks.has(s)) await playlist.stopSound(s);
  }
  // Start what isn't already playing.
  for (const playlist of playlists) if (!playlist.playing) await playlist.playAll();
  for (const ps of tracks) if (!ps.playing) await ps.parent.playSound(ps);

  data.active = mood.id;
  await saveMoods(data);
  if (docs.length < mood.items.length) ui.notifications.warn(`Soundry: some of "${mood.name}" no longer exists and was skipped.`);
}

/** Create a mood (from what's playing, if anything) and open it for editing. */
export async function newMood() {
  const data = getMoods();
  const items = captureNow();
  const mood = { id: foundry.utils.randomID(), name: `Mood ${data.list.length + 1}`, color: COLORS[data.list.length % COLORS.length], items, trigger: "", scenes: [] };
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

/** Add a playlist or track to a mood (ignores duplicates and other document types). */
export async function addToMood(id, uuid) {
  const doc = uuid && fromUuidSync(uuid);
  if (!doc || !["Playlist", "PlaylistSound"].includes(doc.documentName)) {
    return ui.notifications.warn("Soundry: drop a playlist or a track onto a mood.");
  }
  return updateMood(id, mood => { if (!mood.items.some(i => i.uuid === uuid)) mood.items.push({ uuid }); });
}

export async function removeFromMood(id, uuid) {
  return updateMood(id, mood => { mood.items = mood.items.filter(i => i.uuid !== uuid); });
}

/** Read a playlist or track uuid from a drag: Foundry's sidebar, or a Soundry board button. */
export function uuidFromDrop(event) {
  try {
    const data = JSON.parse(event.dataTransfer.getData("text/plain"));
    if (["Playlist", "PlaylistSound"].includes(data.type) && data.uuid) return data.uuid;
    if (data.soundryPad !== undefined && data.uuid) return data.uuid;
  } catch { /* not ours */ }
  return null;
}

/** Window for building a mood: drag things in, or tick them in the library list. */
export class MoodEditor extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    classes: ["soundry-mood-editor"],
    tag: "section",
    window: { title: "Edit mood", icon: "fa-solid fa-masks-theater", resizable: true },
    position: { width: 720, height: 600 }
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
  }

  get mood() { return getMoods().list.find(m => m.id === this.moodId); }

  get title() { return `Mood: ${this.mood?.name ?? ""}`; }

  async _prepareContext() { return {}; }

  async _renderHTML() {
    const mood = this.mood;
    const el = document.createElement("div");
    el.className = "soundry-body";
    if (!mood) { el.innerHTML = `<p class="soundry-hint">This mood was deleted.</p>`; return el; }
    const included = new Set(mood.items.map(i => i.uuid));

    const items = mood.items.map(i => {
      const doc = fromUuidSync(i.uuid);
      const kind = doc?.documentName === "Playlist" ? "playlist" : "track";
      const name = doc ? doc.name : "Missing";
      const sub = !doc ? "Deleted" : kind === "playlist" ? `Whole playlist · ${doc.sounds.size} tracks` : doc.parent.name;
      return `<li class="me-item ${doc ? "" : "missing"}">
        <i class="fa-solid ${kind === "playlist" ? "fa-list" : "fa-music"}"></i>
        <span class="me-name">${escape(name)}<small>${escape(sub)}</small></span>
        <button type="button" class="me-remove" data-remove="${escape(i.uuid)}" title="Take out of this mood"><i class="fa-solid fa-xmark"></i></button>
      </li>`;
    }).join("");

    const library = game.playlists.contents.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)).map(p => {
      const whole = included.has(p.uuid);
      const open = this.expanded.has(p.id);
      const tracks = p.sounds.contents.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)).map(ps => `
        <li class="me-track" data-name="${escape(ps.name.toLowerCase())}" draggable="true" data-drag="${escape(ps.uuid)}">
          <label><input type="checkbox" data-uuid="${escape(ps.uuid)}" ${included.has(ps.uuid) ? "checked" : ""}> ${escape(ps.name)}</label>
        </li>`).join("");
      return `<li class="me-playlist ${open ? "open" : ""}" data-playlist="${p.id}" data-name="${escape(p.name.toLowerCase())}">
        <div class="me-row" draggable="true" data-drag="${escape(p.uuid)}">
          <button type="button" class="me-caret" data-toggle="${p.id}" title="Show tracks"><i class="fa-solid fa-chevron-right"></i></button>
          <label><input type="checkbox" data-uuid="${escape(p.uuid)}" ${whole ? "checked" : ""}> <b>${escape(p.name)}</b></label>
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
        <button type="button" class="soundry-btn" data-action-play title="Switch to this mood now"><i class="fa-solid fa-play"></i> Play</button>
        <button type="button" class="soundry-btn danger" data-action-delete title="Delete this mood"><i class="fa-solid fa-trash"></i></button>
      </div>
      <div class="me-cols">
        <section class="me-panel me-drop">
          <header><span class="soundry-heading">In this mood</span>
            <button type="button" class="soundry-btn small" data-action-capture title="Replace the list with whatever is playing right now"><i class="fa-solid fa-camera"></i> Use what's playing</button></header>
          <ul class="me-items">${items || `<li class="me-empty"><i class="fa-solid fa-hand-pointer"></i>Drag playlists or tracks here, from this window, the Playlists sidebar or your board. Or tick them in the list.</li>`}</ul>
        </section>
        <section class="me-panel">
          <header><span class="soundry-heading">Playlists</span>
            <input type="search" class="me-filter" placeholder="Find a track…" value="${escape(this.filter)}"></header>
          <ul class="me-library">${library}</ul>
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
    const itemsScroll = content.querySelector(".me-items")?.scrollTop ?? 0;
    content.replaceChildren(result);
    content.querySelector(".me-library").scrollTop = scroll;
    const list = content.querySelector(".me-items");
    if (list) list.scrollTop = itemsScroll;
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
    root.querySelector("[data-action-play]").addEventListener("click", () => applyMood(id));
    root.querySelector("[data-action-delete]").addEventListener("click", async () => {
      const ok = await DialogV2.confirm({ window: { title: "Delete mood" }, content: `<p>Delete the mood "${escape(this.mood.name)}"?</p>`, rejectClose: false });
      if (!ok) return;
      await updateMood(id, (m, data) => { data.list = data.list.filter(x => x.id !== id); if (data.active === id) data.active = null; });
      this.close();
    });
    root.querySelector("[data-action-capture]").addEventListener("click", () => {
      const items = captureNow();
      if (!items.length) return ui.notifications.info("Soundry: nothing is playing right now.");
      updateMood(id, m => { m.items = items; });
    });
    root.querySelectorAll("[data-remove]").forEach(b => b.addEventListener("click", () => removeFromMood(id, b.dataset.remove)));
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

    // Drag rows from the library list into the mood.
    root.querySelectorAll("[data-drag]").forEach(row => row.addEventListener("dragstart", ev => {
      ev.stopPropagation();
      const doc = fromUuidSync(row.dataset.drag);
      ev.dataTransfer.setData("text/plain", JSON.stringify({ type: doc?.documentName, uuid: row.dataset.drag }));
    }));
    const zone = root.querySelector(".me-drop");
    zone.addEventListener("dragover", ev => { ev.preventDefault(); zone.classList.add("drop-target"); });
    zone.addEventListener("dragleave", ev => { if (!zone.contains(ev.relatedTarget)) zone.classList.remove("drop-target"); });
    zone.addEventListener("drop", ev => {
      ev.preventDefault();
      zone.classList.remove("drop-target");
      const uuid = uuidFromDrop(ev);
      if (uuid) addToMood(id, uuid);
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

/** HTML for the moods row on the board. */
export function moodsBarHTML() {
  const { active, list } = getMoods();
  const label = { combatStart: "combat starts", combatEnd: "combat ends" };
  const chips = list.map(m => {
    const auto = [label[m.trigger], m.scenes?.length ? `${m.scenes.length} scene${m.scenes.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
    return `<button type="button" class="soundry-mood ${m.id === active ? "active" : ""}" data-mood="${m.id}" style="--mood-color:${escape(m.color)}"
      title="${escape(m.name)}${auto ? ` · also plays when: ${escape(auto)}` : ""} · Right-click to edit · Drop a playlist or track here to add it">
      <i class="dot"></i>${escape(m.name)}${auto ? ` <i class="fa-solid fa-bolt auto"></i>` : ""}</button>`;
  }).join("");
  return `<div class="soundry-moods">
    <span class="soundry-heading">Moods</span>
    ${chips || `<span class="soundry-moods-empty">A mood switches several playlists and tracks at once.</span>`}
    <button type="button" class="soundry-mood add" data-mood-add title="Make a new mood (starting with whatever is playing now)"><i class="fa-solid fa-plus"></i> New mood</button>
  </div>`;
}

export function activateMoodsBar(root) {
  root.querySelectorAll("[data-mood]").forEach(chip => {
    chip.addEventListener("click", () => applyMood(chip.dataset.mood));
    chip.addEventListener("contextmenu", ev => { ev.preventDefault(); MoodEditor.open(chip.dataset.mood); });
    chip.addEventListener("dragover", ev => { ev.preventDefault(); chip.classList.add("drop-target"); });
    chip.addEventListener("dragleave", () => chip.classList.remove("drop-target"));
    chip.addEventListener("drop", async ev => {
      ev.preventDefault();
      ev.stopPropagation();
      chip.classList.remove("drop-target");
      const uuid = uuidFromDrop(ev);
      if (!uuid) return;
      await addToMood(chip.dataset.mood, uuid);
      const mood = getMoods().list.find(m => m.id === chip.dataset.mood);
      ui.notifications.info(`Soundry: added ${fromUuidSync(uuid)?.name} to ${mood?.name}.`);
    });
  });
  root.querySelector("[data-mood-add]")?.addEventListener("click", () => newMood());
}

function moodFor(trigger) {
  return getMoods().list.find(m => m.trigger === trigger);
}

const isController = () => game.users.activeGM?.isSelf ?? false;

export function installMoods() {
  Hooks.on("soundryMoodsChanged", () => {
    for (const app of foundry.applications.instances.values()) if (app instanceof MoodEditor && app.rendered) app.render();
  });
  // Track or playlist names and counts may change too.
  const refreshEditors = foundry.utils.debounce(() => {
    for (const app of foundry.applications.instances.values()) if (app instanceof MoodEditor && app.rendered) app.render();
  }, 200);
  for (const hook of ["createPlaylist", "deletePlaylist", "createPlaylistSound", "deletePlaylistSound"]) Hooks.on(hook, refreshEditors);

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
  if (mod) mod.api = { ...(mod.api ?? {}), applyMood, getMoods, editMood: id => MoodEditor.open(id), addToMood };
}
