/**
 * Soundry mood lanes. A mood is a soundscape with three lanes:
 *
 *   music     one track at a time from its items, Sequential or Shuffle, crossfaded
 *   ambience  everything plays together and loops
 *   effects   each item either loops, or plays now and then at a random gap
 *
 * Every client works out which lane a track belongs to from the active mood
 * (a world setting), so routing, looping and crossfades agree everywhere.
 * The active GM runs the engine in moods.js that actually starts and stops tracks.
 */
import { MODULE_ID } from "./crossfade.js";

export const LANES = [
  { id: "music", name: "Music", bus: "music", icon: "fa-music" },
  { id: "ambience", name: "Ambience", bus: "ambience", icon: "fa-wind" },
  { id: "effects", name: "Effects", bus: "sfx", icon: "fa-burst" }
];

/** Filled in by moods.js: what to do when a lane track hands off or ends. */
export const laneHandlers = { advance: null, effectEnded: null };

const SEQUENCED = () => [CONST.PLAYLIST_MODES.SEQUENTIAL, CONST.PLAYLIST_MODES.SHUFFLE];

/** Guess a lane for a playlist or track from its bus or channel. */
export function guessLane(doc) {
  const flag = doc?.getFlag?.(MODULE_ID, "bus") ?? doc?.parent?.getFlag?.(MODULE_ID, "bus");
  const channel = doc?.channel || doc?.parent?.channel;
  const bus = flag ?? (channel === "environment" ? "ambience" : channel === "interface" ? "sfx" : "music");
  return LANES.find(l => l.bus === bus)?.id ?? "music";
}

/** Bring an older flat mood ({items}) up to the lane shape. Returns a new object. */
export function normalizeMood(mood) {
  const m = foundry.utils.deepClone(mood);
  if (!m.lanes) {
    m.lanes = {};
    for (const item of m.items ?? []) {
      const lane = guessLane(fromUuidSync(item.uuid));
      (m.lanes[lane] ??= { items: [] }).items.push({ uuid: item.uuid });
    }
  }
  for (const { id } of LANES) {
    const lane = (m.lanes[id] ??= {});
    lane.items ??= [];
    lane.level ??= 1;
    if (id === "music") lane.order ??= "sequential";
    if (id === "effects") for (const it of lane.items) { it.mode ??= "loop"; it.min ??= 20; it.max ??= 60; }
  }
  delete m.items;
  return m;
}

/** The tracks an item stands for: a track, or every track of a playlist in its order. */
export function expandItem(item) {
  const doc = fromUuidSync(item.uuid);
  if (!doc) return [];
  if (doc.documentName === "PlaylistSound") return [doc];
  if (doc.documentName === "Playlist") return doc.sounds.contents.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
  return [];
}

let cache = null;
let switchedAt = 0;

export function invalidateLanes() { cache = null; }

/** Called when moods change, so tracks stopped or started by a mood switch fade smoothly. */
export function markSwitch() { switchedAt = Date.now(); }
export function switchedRecently() { return Date.now() - switchedAt < 5000; }

export function activeMood() {
  const data = game.settings.get(MODULE_ID, "moods");
  const mood = data?.list?.find(m => m.id === data.active);
  return mood ? normalizeMood(mood) : null;
}

/** Map of PlaylistSound id -> {lane, item, mood} for the active mood. */
function ownership() {
  if (cache) return cache;
  const map = new Map();
  const mood = activeMood();
  let musicCount = 0;
  if (mood) {
    for (const { id } of LANES) {
      for (const item of mood.lanes[id].items) {
        for (const ps of expandItem(item)) {
          if (map.has(ps.id)) continue;
          map.set(ps.id, { lane: id, item, mood });
          if (id === "music") musicCount++;
        }
      }
    }
  }
  cache = { map, mood, musicCount };
  return cache;
}

/** Which lane of the active mood a track belongs to, or null. */
export function laneOf(ps) {
  if (!ps?.id) return null;
  return ownership().map.get(ps.id) ?? null;
}

export function musicCount() { return ownership().musicCount; }

/** Should this lane track loop by itself? undefined when the track is not in a lane. */
export function laneRepeats(ps) {
  const owner = laneOf(ps);
  if (!owner) return undefined;
  if (owner.lane === "music") return musicCount() <= 1;
  if (owner.lane === "ambience") return true;
  return owner.item.mode !== "random";
}

/** Level and bus for a lane track (used by the mixer). */
export function laneRouting(ps) {
  const owner = laneOf(ps);
  if (!owner) return null;
  const def = LANES.find(l => l.id === owner.lane);
  return { lane: owner.lane, bus: def.bus, level: owner.mood.lanes[owner.lane].level ?? 1 };
}

export function laneLevel(laneId) {
  return ownership().mood?.lanes?.[laneId]?.level ?? 1;
}

export function isSequenced(playlist) {
  return SEQUENCED().includes(playlist?.mode);
}
