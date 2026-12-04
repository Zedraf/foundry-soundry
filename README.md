# Soundry

Streaming-first audio for Foundry VTT 14. Players hear music right away instead of waiting for each track to finish downloading.

## Why tracks are slow today

Foundry plays a sound in one of two ways:

- **Buffered:** the whole file downloads and decodes before playback. Used for sources shorter than `foundry.audio.Sound.MAX_BUFFER_DURATION`.
- **Streamed:** playback starts as soon as enough data arrives. Used for longer sources.

Most music is shorter than the default cutoff, so it is buffered. This module lowers the cutoff (default 30 seconds) so music and long ambience stream. Short effects stay buffered.

## Soundry board

A Stream Deck-style grid of big buttons for the GM. Open it from the **Soundry board** button at the top of the Playlists sidebar, the Ambient Sound controls, or a keybinding you set in Configure Controls.

- Drag a playlist or a track from the Playlists sidebar onto a button.
- Click a button to play or stop it. Playing buttons glow and show a progress bar.
- Right-click a button to rename, recolour or remove it. Drag a button onto another to move or swap them.
- Use page tabs to group buttons (for example Music, Combat, Effects). Right-click a tab to rename or delete it.
- **Stop all** stops every playing playlist.

The layout is saved in the world, so it is the same for every GM.

### Looping

Each button has a loop toggle in its top corner.

- **Track buttons** switch the track's own repeat on or off.
- **Playlist buttons** cycle through three modes: **Loop playlist** (Foundry's normal behaviour, it goes round forever), **Loop track** (the current track repeats without a gap) and **No loop** (the playlist stops after its last track).

### Moods

A mood drops the table into a soundscape in one click. It has three lanes, each routed to its mixer bus with its own level:

- **Music** plays one track at a time from its playlists and tracks, **In order** or **Shuffle**, crossfading between them and starting over at the end.
- **Ambience** plays everything in it together, looping.
- **Effects** each either **Loop**, or play once now and then at a **Random** gap you set (for example every 20 to 60 seconds). A random effect that is a playlist picks a different track each time.

Clicking a mood fades out everything that isn't part of it; anything already playing that belongs to it keeps going. Click the active mood again to fade it out.

- **New mood** creates one (starting with whatever is playing, sorted into lanes by bus) and opens its editor. Right-click a mood to edit it.
- In the editor, drag playlists or tracks into a lane, from the editor's list, the Playlists sidebar or your board, or drag items between lanes. Ticking an item in the list adds it to the lane that matches its bus.
- Drop a playlist, track or board button onto a mood chip to add it to the matching lane.
- A mood can also play automatically **when combat starts**, **when combat ends**, or when particular scenes are activated.

## Mixer

Open it from the **Mixer** button on the board, the Ambient Sound controls, or a keybinding.

Signal flow on every computer: **track → playlist → bus → master → that person's own Foundry volume sliders**.

- **Button faders:** each board button has a level slider. On a track button it sets the track's volume. On a playlist button it sets a gain for the whole playlist, keeping the tracks' relative levels.
- **Busses:** Music, Ambience and Effects to start with. Add more with **+ Bus**, and right-click a bus to rename, recolour or delete it. Each bus has a fader and a mute.
- **Routing:** right-click a board button and pick its bus. A playlist's bus applies to all its tracks unless a track has its own. Changing a bus re-routes sound that is already playing.
- **Master:** one fader after all busses.
- **Host and Players:** two sliders on the Master strip. **Host** sets the overall level GMs hear, and **Players** sets the overall level everyone else hears.

Levels are shared through world settings, so every client applies them live. Only Soundry-routed playlist audio passes through the mixer; ambient sounds placed on scenes don't yet.

## Library check and conversion

Open **Library** on the board (or **Check library** in the module settings) and click **Check library**. Soundry checks every track in every playlist and lists:

- **Missing** files (the track points at a file that isn't there). **Remove** deletes those tracks from their playlists, after a confirmation.
- **Heavy** files: lossless files over 8 MB, or any file over 20 MB. These cost your players the most bandwidth.

**Convert** makes an Ogg Opus copy (160 kbps) next to the original, in your own browser, and switches the track to it. A 55 MB FLAC becomes about 5.5 MB in a few seconds and sounds the same. The original file is kept, so you can delete it from your Data folder yourself once you're happy. Tracks longer than 20 minutes are skipped, because decoding them would need too much memory.

## Seamless loop maker

Some tracks jump or click when they loop. The loop maker blends a track's last few seconds into its first few, so the end flows straight back into the start.

Open it from a track's right-click menu in the Playlists sidebar (**Make seamless loop**), a track button's right-click dialog on the board, or **Loop maker** in the library check. Pick the blend length (1 to 10 seconds), optionally trim silence at the start and end, and **Preview the loop point** to hear the seam on your own computer. **Make seamless loop** saves an Ogg Opus file named "… (loop).ogg" next to the original and either switches the track to it or adds it as a new track. The loop is set to repeat and plays from memory, so there is no gap when it starts over.

## Crossfade and preload

In Sequential and Shuffle playlists, Soundry starts the next track a few seconds before the current one ends, and the two fade into each other. Core Foundry waits for a track to end before starting the next, so there is always a short silence.

- **Crossfade between tracks (seconds):** default 4. Set 0 to turn it off. Tracks set to repeat, and tracks shorter than about twice the crossfade, use Foundry's normal behavior.
- **Preload next track (seconds before the end):** default 30 (Foundry's default is 20). Each player starts loading the next track this early.

Only the active GM's client advances the playlist, so the hand-off happens once for everyone.

## Install

1. In Foundry's setup screen, open **Add-on Modules** and click **Install Module**.
2. Paste this into **Manifest URL** and click **Install**:

   ```
   https://github.com/Zedraf/foundry-soundry/releases/latest/download/module.json
   ```

3. Enable **Soundry** in your world's module settings.
4. Adjust **Stream tracks longer than (seconds)** in Configure Settings if needed. Everyone reloads after a change.

Foundry checks the same URL for updates, so **Update** in Add-on Modules picks up new releases.

### Publishing a release

Bump `version` in `module.json` and merge to `main`. The Release workflow zips the module and publishes `module.json` and `module.zip` as release `v<version>`, which Foundry then offers as an update. Pushing a `v*` tag or running the workflow by hand from the Actions tab does the same.

## Check that it works

Open the browser console (F12) while music plays and run:

```js
game.modules.get("foundry-soundry").api.inspect()
```

Each playing sound shows `streamed` or `buffered`.

## Roadmap

1. Streaming by default
2. Crossfade and preload between playlist tracks
3. Soundry board
4. Mixer with button faders, busses, master and Host/Players levels (this version)
5. Moods with crossfades, scene and combat triggers, GM panel
6. Ambience layers, darkness triggers, settings
