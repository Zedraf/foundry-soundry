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

/** Save what's playing as a new mood. */
export async function saveCurrentAsMood() {
  const items = captureNow();
  if (!items.length) return ui.notifications.info("Soundry: play the music and ambience you want first, then save them as a mood.");
  const data = getMoods();
  const name = await DialogV2.prompt({
    window: { title: "Save mood" },
    content: `<div class="form-group"><label>Name</label><input type="text" name="name" placeholder="Tavern, Battle, Dungeon…" autofocus></div>
      <p class="hint">Saves what's playing now: ${escape(describe(items).join(", "))}</p>`,
    ok: { label: "Save", icon: "fa-solid fa-check", callback: (ev, button) => button.form.elements.name.value.trim() },
    rejectClose: false
  });
  if (!name) return;
  const mood = { id: foundry.utils.randomID(), name, color: COLORS[data.list.length % COLORS.length], items, trigger: "", scenes: [] };
  data.list.push(mood);
  data.active = mood.id;
  return saveMoods(data);
}

/** Edit a mood: name, colour, automatic triggers, or re-capture what's playing. */
export async function editMood(id) {
  const data = getMoods();
  const mood = data.list.find(m => m.id === id);
  if (!mood) return;
  const triggers = [["", "Only when I click it"], ["combatStart", "When combat starts"], ["combatEnd", "When combat ends"]];
  const scenes = game.scenes.contents.map(s => `<label class="soundry-check"><input type="checkbox" name="scene" value="${s.id}" ${mood.scenes?.includes(s.id) ? "checked" : ""}> ${escape(s.name)}</label>`).join("");
  const content = `
    <div class="form-group"><label>Name</label><input type="text" name="name" value="${escape(mood.name)}"></div>
    <div class="form-group"><label>Colour</label><input type="color" name="color" value="${escape(mood.color)}"></div>
    <div class="form-group"><label>Play automatically</label><select name="trigger">${triggers.map(([v, l]) => `<option value="${v}" ${mood.trigger === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
    ${scenes ? `<div class="form-group stacked"><label>Also play when these scenes are activated</label><div class="soundry-scenes">${scenes}</div></div>` : ""}
    <p class="hint">Plays: ${escape(describe(mood.items).join(", ") || "nothing")}</p>`;
  const result = await DialogV2.wait({
    window: { title: `Edit mood: ${mood.name}` },
    position: { width: 420 },
    content,
    buttons: [
      { action: "save", label: "Save", icon: "fa-solid fa-check", default: true,
        callback: (ev, button) => {
          const f = button.form.elements;
          return { name: f.name.value.trim() || mood.name, color: f.color.value, trigger: f.trigger.value,
            scenes: [...button.form.querySelectorAll('input[name="scene"]:checked')].map(i => i.value) };
        } },
      { action: "recapture", label: "Use what's playing now", icon: "fa-solid fa-camera", callback: () => "recapture" },
      { action: "delete", label: "Delete", icon: "fa-solid fa-trash", callback: () => "delete" }
    ],
    rejectClose: false
  });
  if (!result) return;
  if (result === "delete") {
    data.list = data.list.filter(m => m.id !== id);
    if (data.active === id) data.active = null;
  } else if (result === "recapture") {
    const items = captureNow();
    if (!items.length) return ui.notifications.info("Soundry: nothing is playing, so the mood was left as it was.");
    mood.items = items;
  } else {
    // A trigger belongs to one mood at a time.
    if (result.trigger) for (const m of data.list) if (m !== mood && m.trigger === result.trigger) m.trigger = "";
    Object.assign(mood, result);
  }
  return saveMoods(data);
}

/** HTML for the moods row on the board. */
export function moodsBarHTML() {
  const { active, list } = getMoods();
  const label = { combatStart: "combat starts", combatEnd: "combat ends" };
  const chips = list.map(m => {
    const auto = [label[m.trigger], m.scenes?.length ? `${m.scenes.length} scene${m.scenes.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
    return `<button type="button" class="soundry-mood ${m.id === active ? "active" : ""}" data-mood="${m.id}" style="--mood-color:${escape(m.color)}"
      title="${escape(m.name)}${auto ? ` · also plays when: ${escape(auto)}` : ""} · Right-click to edit">
      <i class="dot"></i>${escape(m.name)}${auto ? ` <i class="fa-solid fa-bolt auto"></i>` : ""}</button>`;
  }).join("");
  return `<div class="soundry-moods">
    <span class="soundry-heading">Moods</span>
    ${chips || `<span class="soundry-moods-empty">Play some music and ambience, then save it as a mood.</span>`}
    <button type="button" class="soundry-mood add" data-mood-add title="Save what's playing now as a mood"><i class="fa-solid fa-plus"></i> Save mood</button>
  </div>`;
}

export function activateMoodsBar(root) {
  root.querySelectorAll("[data-mood]").forEach(chip => {
    chip.addEventListener("click", () => applyMood(chip.dataset.mood));
    chip.addEventListener("contextmenu", ev => { ev.preventDefault(); editMood(chip.dataset.mood); });
  });
  root.querySelector("[data-mood-add]")?.addEventListener("click", () => saveCurrentAsMood());
}

function moodFor(trigger) {
  return getMoods().list.find(m => m.trigger === trigger);
}

const isController = () => game.users.activeGM?.isSelf ?? false;

export function installMoods() {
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
  if (mod) mod.api = { ...(mod.api ?? {}), applyMood, getMoods };
}
