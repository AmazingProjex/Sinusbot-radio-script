# SinusBot YouTube Auto Radio (`!qyt`)

A zero-dependency SinusBot script (`youtube-auto-radio.js`) that keeps the music going automatically by queueing related YouTube tracks via `media.enqueueYt()` (the same backend as `!qyt`) right before the current song finishes whenever the queue is empty — based on previously played songs.

## Features

- **Built for SinusBot + `yt-dlp` + default commands**: Calls `media.enqueueYt(url)` (same as `!qyt`, or optionally `media.enqueueYtdl(url)` for `!qytdl`), which uses your configured `YoutubeDLPath` (`yt-dlp`) automatically. Automatically registers `!radio` in `!help` if `command.js` is active (with a built-in fallback if not).
- **Seamless pre-end queueing**: Monitors playback (`audio.getTrackPosition()` vs `track.duration()`) and enqueues the next song before the current track finishes (default: `25` seconds left, giving `yt-dlp` time to download) whenever `media.getQueue()` is empty.
- **`trackEnd` safety net**: If a track has unknown duration or ends early with an empty queue, queues a recommendation and calls `media.playQueueNext()` once `yt-dlp` finishes.
- **Multi-seed recommendations (no API key required)**:
  - Tracks songs requested via all default commands (`!qyt`, `!yt`, `!qytdl`, `!ytdl`, `!ytstream`, `!streamyt`) and prioritizes user-requested songs so the radio stays on-vibe and doesn't drift.
  - Queries **YouTube Music Radio (`RDAMVM`)** first, with automatic fallbacks to **YouTube Web Mix / Related (`RD`)** and **YouTube Watch Page `ytInitialData`**.
  - Resolves non-YouTube tracks (such as uploaded local files) via YouTube search using their title/artist so they also seed recommendations.
  - Scores candidates across multiple previous songs so tracks related to several recent songs rank higher.
- **Smart filtering & reliability**:
  - Avoids repeating the last *N* played songs (by both video ID and normalized title, catching "(Official Video)" / "(Lyrics)" duplicates).
  - Filters out live streams, YouTube Shorts (configurable min length), and hour-long mixes/podcasts (configurable max length).
  - Automatically retries with the next recommended song if `yt-dlp` fails (`ytdl.error`).
  - Respects manual `!stop` and `!!stop` so it won't restart playback until someone plays a track again.
  - Persists song history and on/off state per SinusBot instance via `store`.
- **Works on both TeamSpeak 3 and Discord** (SinusBot `>= 1.0.0`).

## Requirements

- SinusBot `>= 1.0.0` (V8 scripting engine)
- `yt-dlp` configured in SinusBot `config.ini` (`YoutubeDLPath = "/path/to/yt-dlp"`)
- Permission to allow the `http` script module (prompted automatically when enabling the script in the SinusBot web UI)

## Installation

1. Copy [`youtube-auto-radio.js`](./youtube-auto-radio.js) into your SinusBot `scripts/` directory (for example `/opt/sinusbot/scripts/youtube-auto-radio.js`).
2. Restart SinusBot so it detects the new script.
3. Open the SinusBot web interface → **Settings → Scripts**.
4. Enable **YouTube Auto Radio (!qyt)**, adjust any settings you like, and click **Save**.

> **Note:** No API keys are required. If you already have SinusBot's default `sinusbot-commands.js` + `command.js` enabled, `!radio` automatically integrates with `!help` / `!man radio` and coexists with `!qyt`, `!yt`, `!ytdl`, `!qytdl`, `!ytstream`, `!stop`, and `!!stop`.

## Chat Commands

Uses your SinusBot instance's configured command prefix (default `!`):

| Command | Description |
| --- | --- |
| `!radio` / `!radio status` | Show current status (ON/OFF), queue mode (`!qyt` / `!qytdl`), history count, lead time, and recent seed songs |
| `!radio on` | Enable Auto Radio |
| `!radio off` | Disable Auto Radio |
| `!radio next` | Immediately pick and enqueue a recommended song via `yt-dlp` |
| `!radio history` | Show the last 5 recorded songs used for recommendations |
| `!radio clear` | Clear the saved song history |

## Configuration Options

All options are editable from the SinusBot Web UI under **Settings → Scripts → YouTube Auto Radio (!qyt)**:

- **Auto Radio status on startup**: Start enabled (default) or disabled.
- **Queue method**: `!qyt` (`media.enqueueYt`, default — temp download via `yt-dlp` without saving to library) or `!qytdl` (`media.enqueueYtdl` — download, save to library, and enqueue).
- **Lead time before track ends**: Seconds remaining on the current track before enqueueing the next song (default: `25` seconds to give `yt-dlp` download buffer).
- **Number of previous songs to base recommendations on**: Rolling seed window (default: `5`).
- **Avoid repeating the last N played songs**: Deduplication window (default: `50`).
- **Minimum / Maximum recommended song length**: Defaults to `60` seconds min and `12` minutes max to skip Shorts and long compilations.
- **Recommendation source**: `Auto` (YT Music Radio → YT Mix → Watch Page), `YouTube Music Radio only`, or `YouTube Mix / Related only`.
- **Announce auto-queued songs in channel chat**: Post the queued song title and link to channel chat (default: `Yes`).
- **Safety net on track end**: Enqueue if a track finishes with an empty queue (default: `Yes`).
- **Pause when alone**: Don't auto-queue when no other users are in the bot's channel.
- **Skip when playlist active**: Don't auto-queue while a local SinusBot playlist is active.
- **Fallback URLs or search queries**: Optional list (one per line) used only if no song history exists yet.
- **Debug logging**: Verbose `[AutoRadio:DEBUG]` output in the SinusBot instance log.

## Running Tests

The repository includes a Node.js test suite (using a mock SinusBot 1.0+ runtime, no npm install required):

```bash
node --test test/youtube-auto-radio.test.js
```