/**
 * Soundry: streaming-first playback.
 *
 * Foundry's Sound class decodes "short" sources fully into an AudioBuffer
 * (the whole file must download first) and streams "long" sources through an
 * HTMLAudioElement. The cutoff is the static Sound.MAX_BUFFER_DURATION (seconds).
 * Lowering it makes ordinary music tracks stream, so playback starts quickly.
 */
import { MODULE_ID, registerCrossfadeSettings, installCrossfade } from "./crossfade.js";
import { registerBoardSettings, installBoard } from "./board.js";
import { registerMixerSettings, installMixer } from "./mixer.js";
import { installLoop } from "./loop.js";
import { registerLibrarySettings, installLibrary } from "./library.js";
import { registerMoodSettings, installMoods } from "./moods.js";
import { installLoopMaker } from "./loopmaker.js";

const SETTING = "streamThreshold";

let foundryDefault = null;

function SoundClass() {
  return foundry?.audio?.Sound;
}

function applyThreshold() {
  const Sound = SoundClass();
  if (!Sound || !("MAX_BUFFER_DURATION" in Sound)) {
    console.warn(`${MODULE_ID} | Sound.MAX_BUFFER_DURATION not found; streaming threshold not applied.`);
    return;
  }
  foundryDefault ??= Sound.MAX_BUFFER_DURATION;
  const seconds = Number(game.settings.get(MODULE_ID, SETTING));
  Sound.MAX_BUFFER_DURATION = seconds;
  console.log(`${MODULE_ID} | Buffer cutoff ${foundryDefault}s -> ${seconds}s. Sounds longer than this now stream.`);
}

/** Console helper: list what is playing and whether each sound is buffered or streamed. */
function inspect() {
  const rows = [];
  for (const sound of game.audio.playing.values()) {
    rows.push({
      src: sound.src,
      mode: sound.isBuffer ? "buffered" : "streamed",
      duration: Math.round(sound.duration ?? 0),
      context: sound.context === game.audio.music ? "music"
        : sound.context === game.audio.environment ? "environment"
        : sound.context === game.audio.interface ? "interface" : "other"
    });
  }
  console.table(rows);
  return { foundryDefault, current: SoundClass()?.MAX_BUFFER_DURATION, playing: rows };
}

Hooks.once("init", () => {
  game.settings.register(MODULE_ID, SETTING, {
    name: "Stream tracks longer than (seconds)",
    hint: "Tracks longer than this play while they download instead of waiting for the whole file. Shorter sounds are fully loaded for precise timing. Every player must reload after a change.",
    scope: "world",
    config: true,
    type: Number,
    range: { min: 0, max: 600, step: 5 },
    default: 30,
    requiresReload: true
  });
  registerCrossfadeSettings();
  registerBoardSettings();
  registerMixerSettings();
  registerLibrarySettings();
  registerMoodSettings();
});

Hooks.once("setup", () => {
  applyThreshold();
  installCrossfade();
  installLoop();
  installMixer();
  installBoard();
  installLibrary();
  installMoods();
  installLoopMaker();
});

Hooks.once("ready", () => {
  const mod = game.modules.get(MODULE_ID);
  if (mod) mod.api = { ...(mod.api ?? {}), inspect };
});
