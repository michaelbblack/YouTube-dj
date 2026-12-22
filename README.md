# YouTube DJ

Beat-matched mixing of YouTube playlists. Load a playlist, let the server download and analyze the
audio (tempo, beat grid, key, energy), then play an automatic DJ mix with beat-matched transitions —
or mix by hand, on screen or with a MIDI controller.

Everything runs on Node.js. There is no Python and nothing to install with a system package manager.

## Quick start

```bash
npm install
npm start
```

Open http://localhost:3000.

- **Offline Demo** needs no internet: five synthetic tracks are generated, analyzed by the real
  analyzer and mixed. Use it to check that audio works in your browser.
- **Load Playlist** takes a YouTube playlist link (or a single video link).
- **Demo Playlist** loads five well-known YouTube videos.

Then: **Analyze All** → **AUTO MIX**.

Requirements: Node.js 22 (20 and newer also work; npm then prints a harmless engine warning).
`npm install` brings its own ffmpeg; the server downloads the current `yt-dlp` release on first
start and keeps it up to date.

## How it works

```
YouTube ──yt-dlp──▶ audio file ──ffmpeg──▶ AAC for playback (stereo, original quality when possible)
                                    └────▶ mono PCM ──▶ analyzer (worker thread)
                                                         tempo · beat grid · downbeats · key · energy · mix points
browser:  two <audio> decks ─▶ EQ ─▶ fader ─▶ crossfader ─▶ master ─▶ limiter ─▶ speakers
          two muted YouTube players follow the decks for the picture
```

- **Hybrid audio.** Sound comes from the server's copy of the audio through the Web Audio API, which
  allows any playback rate, click-free gain changes and scheduled crossfades. The YouTube players are
  muted and only show the video.
- **Analysis** (`server/analyzer.js`, pure JavaScript): mel spectral-flux onsets → autocorrelation
  tempo, checked against the onsets and refined on long lags → dynamic-programming beat tracking →
  a constant-tempo grid fit when the track is steady (otherwise the tracked beats are used) →
  downbeat estimate → key from chroma and Krumhansl-Kessler profiles (Camelot notation).
- **Mix plan** (`server/mixplan.js`): tracks are ordered for small tempo steps and compatible keys.
  Each transition is one of: *smooth* / *blend* (beat-matched, 8–16 beats), *double-time*
  (half/double tempo), *fade* (tempos too far apart to match) or *cut*.
- **Transitions** (`public/dj-engine.js`): the incoming deck is tempo-matched and started two bars
  early, silently, so a phase lock can line its beats up with the outgoing track before the fade is
  audible. The crossfade is an equal-power S-curve scheduled on the audio clock. Afterwards the new
  track glides back to its own tempo.
- **Key lock** (button in the mixer). On: tracks keep their pitch when their tempo is matched; the
  engine compensates for the delay browsers' time-stretching adds. Off: pitch follows tempo like a
  turntable, which gives the tightest beat alignment.

Analysis runs as background jobs: the page polls for per-track progress, so nothing depends on a
single long request, and the server stays responsive while it works.

## Using it

1. Paste a playlist link → **Load Playlist**.
2. **Analyze All**. Each track shows its state (queued → ↓ % → convert → analyze → OK). A red **ERR**
   badge means that track could not be prepared — hover or click it for the reason.
3. **AUTO MIX** plays the planned order. **TRANSITION NOW** brings the next transition forward;
   **STOP** stops.
4. Manual mixing: the **A** / **B** buttons on a track load it onto a deck. Each deck has play, cue,
   sync, eight hot cues (shift-click clears), a tempo slider (±8 %), a 3-band EQ and a volume fader.
5. **Debug Panel**: tempo estimates, beat grid with live playhead, energy map, planned transitions,
   a mix log, and a **System** tab showing the server's tools with a one-click YouTube access test.

## MIDI controllers

Click the **MIDI** badge. Web MIDI works in **Chrome, Edge and Opera** (Firefox needs a permission
add-on). **Safari and all iPhone/iPad browsers do not support Web MIDI.**

- The built-in Hercules mapping matches the published codes of the **DJControl Mix Ultra** and the
  DJControl Mix. Connect the Mix Ultra with its **USB** cable; browsers cannot use its Bluetooth.

| Control | What it does |
| --- | --- |
| Browse knob, LOAD | Choose a playlist track, load it on that deck |
| CUE | Stopped: set the cue point here. Playing: stop and return to it. Shift+CUE always returns |
| Pads 1-8 (Hot Cue mode) | Set a hot cue, then jump to it. Shift+pad forgets it |
| SYNC | Match tempo and beats to the other deck; lit while the tempos match |
| Tempo fader | +/-8 %. After SYNC it takes over only once it reaches the current tempo, so nothing jumps |
| Jog wheel | Playing: nudge. Stopped: scrub. Shift: fast seek |
| Volume faders, crossfader, master, EQ | As labelled |
| Centre button | AUTO MIX on/off |

  Loop, FX and Neural Mix pads, the filter knob and headphone (PFL) buttons are not used.
- Cue points are saved on the server per track (`cues.json` in `DATA_DIR`), so they survive reloads
  and work in any browser.
- Any control can be re-assigned with **MIDI Learn** (click an action, move the control). Learned
  controls are stored in the browser; **Reset All Mappings** restores the defaults.
- If the pitch fader runs the wrong way round, tick **Reverse pitch fader direction**.

## Deploying (Railway and similar)

No configuration is needed: `npm ci` and `npm start`. The health endpoint is `/api/health`.

### "Sign in to confirm you're not a bot" on Railway

YouTube decides this mostly by the server's IP address, and Railway's addresses differ from one
machine to the next. In December 2026, with the same ordinary playlist tracks, some Railway machines
were refused for every track and others for none. What the app does about it: it uses IPv4 (IPv6 did
much worse: 2 of 10 against 10 of 10 on the same machine) and retries refused tracks with YouTube's
other player clients, starting with the embedded player.

If it still happens:

1. **Debug Panel -> System -> Test YouTube access** checks ordinary tracks and shows the reason.
2. **Redeploy** the service (Railway -> Deployments -> Redeploy). It may land on another address.
   Analyze tracks again afterwards: the cache is cleared by a deploy unless `DATA_DIR` is on a volume.
3. Otherwise use cookies or a proxy:

| Variable | Purpose |
| --- | --- |
| `YTDLP_COOKIES` | Contents of a Netscape-format `cookies.txt` exported from a signed-in browser (or `YTDLP_COOKIES_B64` for the same, base64-encoded) |
| `YTDLP_PROXY` | Proxy URL for yt-dlp, e.g. a residential proxy |
| `YTDLP_EXTRA_ARGS` | Extra yt-dlp arguments, e.g. `--extractor-args "youtube:player_client=tv"` |
| `DATA_DIR` | Where downloads and analyses are cached (point it at a volume to keep them across deploys) |
| `MAX_TRACK_MINUTES` | Longest video to download (default 20) |
| `MAX_PLAYLIST_ITEMS` | Tracks read from a playlist (default 100) |
| `ANALYZE_CONCURRENCY` | Tracks prepared in parallel (default 2) |
| `MAX_CACHE_MB` | Disk budget for cached audio (default 2000) |
| `YTDLP_PATH`, `FFMPEG_PATH` | Use specific binaries instead of the managed ones |

## Tests

```bash
npm test                 # analyzer accuracy, mix planner, YouTube error handling, server API
node test/e2e/run.js     # browser tests (needs Playwright + Chromium installed separately)
node scripts/analyze-file.js song.mp3   # run the analyzer on a local file
```

The tests use a stand-in for yt-dlp (`test/fixtures/fake-yt-dlp.js`), so they need no network. The
browser tests cover the full demo mix (including beat alignment measured from the audio output), the
playlist → analyze → mix flow, manual deck controls, a simulated MIDI controller, the muted-video
sync and the phone layout.

## Notes

- Use this with content you have the right to download and play. Downloading from YouTube may be
  against its terms of service.
- Tempo is reported between 70 and 180 BPM; slower or faster music is read in double or half time.
- Key detection is an estimate and can confuse a key with its dominant or relative key.
- Tracks with a drifting tempo (live drummers, rubato) get a beat grid that follows the music; if no
  steady beat is found, transitions to and from that track are plain crossfades.
