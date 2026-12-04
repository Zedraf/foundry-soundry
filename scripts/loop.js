/**
 * Soundry loop modes for a whole playlist.
 *
 *   playlist  keep going round the playlist (Foundry's normal Sequential/Shuffle behaviour)
 *   track     repeat whichever track is playing, gaplessly
 *   off       stop after the last track
 *
 * Stored as the playlist flag `foundry-soundry.loop`. A single track's own
 * loop is Foundry's `repeat` field, which the board toggles directly.
 */
import { MODULE_ID } from "./crossfade.js";
import { laneOf, laneRepeats, laneHandlers } from "./lanes.js";

export const LOOP_MODES = ["playlist", "track", "off"];

const modes = () => CONST.PLAYLIST_MODES;

/** Does this playlist advance from track to track? */
export function isSequenced(playlist) {
  return [modes().SEQUENTIAL, modes().SHUFFLE].includes(playlist?.mode);
}

/** The playlist's loop mode, with Foundry's own behaviour as the default. */
export function loopMode(playlist) {
  const flag = playlist?.getFlag?.(MODULE_ID, "loop");
  const allowed = isSequenced(playlist) ? LOOP_MODES : ["track", "off"];
  if (allowed.includes(flag)) return flag;
  return isSequenced(playlist) ? "playlist" : "off";
}

/** The next mode when the loop button is clicked. */
export function nextLoopMode(playlist) {
  const allowed = isSequenced(playlist) ? LOOP_MODES : ["off", "track"];
  return allowed[(allowed.indexOf(loopMode(playlist)) + 1) % allowed.length];
}

/** Should this track repeat, counting its playlist's loop mode? */
export function repeats(ps) {
  const lane = laneRepeats(ps);
  if (lane !== undefined) return lane;
  return !!ps?.repeat || loopMode(ps?.parent) === "track";
}

/** Is this the last track before an "off" playlist stops? */
export function endsPlaylist(ps) {
  if (laneOf(ps)) return false;
  const playlist = ps?.parent;
  if (!isSequenced(playlist) || loopMode(playlist) !== "off") return false;
  const order = playlist.playbackOrder;
  return order[order.length - 1] === ps.id;
}

/** Run fn with `repeat` showing the effective value, so Foundry's own logic loops the sound natively. */
function withRepeat(ps, fn) {
  const own = ps.repeat;
  const effective = repeats(ps);
  if (own === effective) return fn();
  ps.repeat = effective;
  try { return fn(); }
  finally { ps.repeat = own; }
}

export async function setLoopMode(playlist, mode) {
  return playlist.setFlag(MODULE_ID, "loop", mode);
}

export function installLoop() {
  const soundPath = "CONFIG.PlaylistSound.documentClass.prototype";
  const listPath = "CONFIG.Playlist.documentClass.prototype";

  const wrapSync = function (wrapped, ...args) { return withRepeat(this, () => wrapped(...args)); };
  const wrapFadeOut = function (wrapped, ...args) { return withRepeat(this, () => wrapped(...args)); };
  const wrapPlayNext = async function (wrapped, soundId, options = {}) {
    const direction = options.direction ?? 1;
    const current = soundId ?? this.sounds.find(s => s.playing)?.id;
    const ps = current && this.sounds.get(current);
    if (ps && laneOf(ps)?.lane === "music" && laneHandlers.advance) return laneHandlers.advance(ps, direction);
    if (direction === 1 && ps && endsPlaylist(ps)) return this.stopAll();
    return wrapped(soundId, options);
  };

  // A mood lane track that ends is handled by the mood engine, not the playlist.
  const wrapSoundEnd = async function (wrapped, sound, ...rest) {
    const owner = laneOf(sound);
    if (owner?.lane === "music" && laneHandlers.advance) return laneHandlers.advance(sound, 1);
    if (owner?.lane === "effects" && laneHandlers.effectEnded) return laneHandlers.effectEnded(sound);
    return wrapped(sound, ...rest);
  };

  if (globalThis.libWrapper) {
    libWrapper.register(MODULE_ID, `${listPath}._onSoundEnd`, wrapSoundEnd, "MIXED");
    libWrapper.register(MODULE_ID, `${soundPath}.sync`, wrapSync, "WRAPPER");
    libWrapper.register(MODULE_ID, `${soundPath}._scheduleFadeOut`, wrapFadeOut, "WRAPPER");
    libWrapper.register(MODULE_ID, `${listPath}.playNext`, wrapPlayNext, "MIXED");
  } else {
    const sp = CONFIG.PlaylistSound.documentClass.prototype;
    const lp = CONFIG.Playlist.documentClass.prototype;
    for (const [proto, name, wrapper] of [[sp, "sync", wrapSync], [sp, "_scheduleFadeOut", wrapFadeOut], [lp, "playNext", wrapPlayNext], [lp, "_onSoundEnd", wrapSoundEnd]]) {
      const original = proto[name];
      proto[name] = function (...args) { return wrapper.call(this, original.bind(this), ...args); };
    }
  }

  // A loop change applies to whatever is already playing, on every client.
  Hooks.on("updatePlaylist", (playlist, changes) => {
    if (!foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.loop`)) return;
    for (const ps of playlist.sounds) if (ps.playing && ps.sound?.playing) ps.sync();
  });
}
