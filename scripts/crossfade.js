/**
 * Soundry: preload and crossfade for Sequential and Shuffle playlists.
 *
 * Core Foundry only starts the next track after the current one has fully
 * ended, so its fade-out and the next fade-in happen one after the other.
 * Here the active GM advances the playlist a few seconds before the end, and
 * both tracks fade over the same window, so they overlap.
 */
export const MODULE_ID = "foundry-soundry";
import { repeats, endsPlaylist } from "./loop.js";
import { laneOf, switchedRecently } from "./lanes.js";
const PLAYLIST_MODES = () => CONST.PLAYLIST_MODES;

/** Small gap so the outgoing fade finishes just before the file's natural end. */
const END_MARGIN = 0.25;

const timers = new WeakMap();

export function registerCrossfadeSettings() {
  game.settings.register(MODULE_ID, "crossfadeSeconds", {
    name: "Crossfade between tracks (seconds)",
    hint: "In Sequential and Shuffle playlists, the next track starts this many seconds before the current one ends, and the two fade into each other. 0 turns crossfading off and uses Foundry's normal fades.",
    scope: "world",
    config: true,
    type: Number,
    range: { min: 0, max: 15, step: 1 },
    default: 4
  });
  game.settings.register(MODULE_ID, "preloadSeconds", {
    name: "Preload next track (seconds before the end)",
    hint: "How early each player starts loading the next track in a Sequential or Shuffle playlist. Foundry's default is 20.",
    scope: "world",
    config: true,
    type: Number,
    range: { min: 5, max: 120, step: 5 },
    default: 30,
    onChange: applyPreload
  });
}

function crossfadeSeconds() {
  return Number(game.settings.get(MODULE_ID, "crossfadeSeconds")) || 0;
}

function applyPreload() {
  CONFIG.Playlist.autoPreloadSeconds = Number(game.settings.get(MODULE_ID, "preloadSeconds"));
}

/** Does this PlaylistSound take part in crossfading? */
function crossfades(ps) {
  const modes = PLAYLIST_MODES();
  const playlist = ps.parent;
  if (!playlist || repeats(ps) || endsPlaylist(ps)) return false;
  const lane = laneOf(ps)?.lane;
  if (lane === "music") return crossfadeSeconds() > 0;
  if (lane) return false;
  if (![modes.SEQUENTIAL, modes.SHUFFLE].includes(playlist.mode)) return false;
  return crossfadeSeconds() > 0;
}

/** Only one client should advance the playlist. */
function isController() {
  return game.users.activeGM?.isSelf ?? false;
}

function clearTimer(ps) {
  const handle = timers.get(ps);
  if (handle && ps.sound) ps.sound.unschedule(handle);
  timers.delete(ps);
}

/** After a track starts, schedule the hand-off to the next one. */
function scheduleCrossfade(ps) {
  clearTimer(ps);
  if (!crossfades(ps) || !isController()) return;
  const sound = ps.sound;
  const duration = sound?.duration;
  const fade = crossfadeSeconds();
  if (!Number.isFinite(duration) || duration < fade * 2 + 1) return;
  const at = Math.max(0, duration - fade - END_MARGIN);
  const handle = sound.schedule(async () => {
    timers.delete(ps);
    if (!ps.playing || !ps.parent?.playing) return;
    await ps.parent.playNext(ps.id);
  }, at);
  timers.set(ps, handle);
}

/** fadeDuration (ms) drives both the fade-in of a starting track and the fade-out of a stopping one. */
function crossfadeDuration(ps, original) {
  if (!crossfades(ps)) {
    // Mood switches and lane beds fade in and out smoothly; random one-shot effects never fade in.
    const owner = laneOf(ps);
    if (owner?.item?.mode === "random") return original;
    if (!owner && !switchedRecently()) return original;
    const ms = (crossfadeSeconds() || 2) * 1000;
    const duration = ps.sound?.duration;
    const cap = Number.isFinite(duration) ? Math.ceil(duration / 2) * 1000 : Infinity;
    return Math.min(Math.max(original, ms), cap);
  }
  const ms = crossfadeSeconds() * 1000;
  const duration = ps.sound?.duration;
  const cap = Number.isFinite(duration) ? Math.ceil(duration / 2) * 1000 : Infinity;
  return Math.min(Math.max(original, ms), cap);
}

export function installCrossfade() {
  applyPreload();

  // Re-plan the hand-off when looping is switched on or off mid-track.
  const replan = ps => { if (ps.playing && ps.sound?.playing) scheduleCrossfade(ps); };
  Hooks.on("updatePlaylistSound", (ps, changes) => { if ("repeat" in changes) replan(ps); });
  Hooks.on("updatePlaylist", (playlist, changes) => {
    if (foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.loop`)) playlist.sounds.forEach(replan);
  });
  const proto = CONFIG.PlaylistSound.documentClass.prototype;
  const path = "CONFIG.PlaylistSound.documentClass.prototype";

  if (globalThis.libWrapper) {
    libWrapper.register(MODULE_ID, `${path}.fadeDuration`, function (wrapped) {
      return crossfadeDuration(this, wrapped());
    }, "WRAPPER");
    libWrapper.register(MODULE_ID, `${path}._onStart`, async function (wrapped, ...args) {
      const result = await wrapped(...args);
      scheduleCrossfade(this);
      return result;
    }, "WRAPPER");
    libWrapper.register(MODULE_ID, `${path}._onStop`, async function (wrapped, ...args) {
      clearTimer(this);
      return wrapped(...args);
    }, "WRAPPER");
    return;
  }

  // Fallback without libWrapper: patch the prototype directly.
  const fadeDesc = Object.getOwnPropertyDescriptor(proto, "fadeDuration");
  Object.defineProperty(proto, "fadeDuration", {
    configurable: true,
    get() { return crossfadeDuration(this, fadeDesc.get.call(this)); }
  });
  const onStart = proto._onStart;
  proto._onStart = async function (...args) {
    const result = await onStart.apply(this, args);
    scheduleCrossfade(this);
    return result;
  };
  const onStop = proto._onStop;
  proto._onStop = async function (...args) {
    clearTimer(this);
    return onStop.apply(this, args);
  };
}
