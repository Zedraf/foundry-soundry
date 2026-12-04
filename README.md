# Soundry

Streaming-first audio for Foundry VTT 14. Players hear music right away instead of waiting for each track to finish downloading.

## Why tracks are slow today

Foundry plays a sound in one of two ways:

- **Buffered:** the whole file downloads and decodes before playback. Used for sources shorter than `foundry.audio.Sound.MAX_BUFFER_DURATION`.
- **Streamed:** playback starts as soon as enough data arrives. Used for longer sources.

Most music is shorter than the default cutoff, so it is buffered. This module lowers the cutoff (default 30 seconds) so music and long ambience stream. Short effects stay buffered.

## Install (for testing)

1. Copy this folder to `Data/modules/foundry-soundry` on your Foundry server.
2. Enable **Soundry** in your world's module settings.
3. Adjust **Stream tracks longer than (seconds)** in Configure Settings if needed. Everyone reloads after a change.

## Check that it works

Open the browser console (F12) while music plays and run:

```js
game.modules.get("foundry-soundry").api.inspect()
```

Each playing sound shows `streamed` or `buffered`.

## Roadmap

1. Streaming by default (this version)
2. Preload the next track and the next mood
3. Moods with crossfades, scene and combat triggers, GM panel
4. Ambience layers, darkness triggers, settings
