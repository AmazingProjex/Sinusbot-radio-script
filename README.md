# SinusBot YouTube Auto Radio (`!qyt`)

A zero-dependency SinusBot script (`youtube-auto-radio.js`) that keeps the music going automatically by queueing related YouTube tracks via `media.enqueueYt()` (the same backend as `!qyt`) right before the current song finishes whenever the queue is empty — based on previously played songs.

## Features

- **Built for SinusBot + `yt-dlp` + default commands**: Calls `media.enqueueYt(url)` (same as `!qyt`, or optionally `media.enqueueYtdl(url)` for `!qytdl`), which uses your configured `YoutubeDLPath` (`yt-dlp`) automatically. Automatically registers `!radio`, `!yts`, and `!qyts` in `!help` if `command.js` is active (with a built-in fallback if not).
- **YouTube search commands (`!yts` / `!qyts`)**: Search YouTube by song name (no URL or API key needed) and either play immediately (`!yts`, equivalent to `!yt` with `ytStream` fallback) or add to the queue (`!qyts`, equivalent to `!qyt` with auto-start when idle). Both also accept direct YouTube URLs, skip live streams unless requested, retry the next result on `yt-dlp` errors, and seed Auto Radio history as `[user]` requests.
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

## Installation (Ubuntu)

### Standard Ubuntu installation (systemd)

1. **Locate your SinusBot `scripts/` directory** (by default `/opt/sinusbot/scripts`). If you are unsure where SinusBot is installed, check `WorkingDirectory` and `User` in the service definition:
   ```bash
   systemctl cat sinusbot
   ```

2. **Download [`youtube-auto-radio.js`](./youtube-auto-radio.js) into your SinusBot `scripts/` directory**:
   ```bash
   sudo curl -fsSL https://raw.githubusercontent.com/AmazingProjex/Sinusbot-radio-script/main/youtube-auto-radio.js \
     -o /opt/sinusbot/scripts/youtube-auto-radio.js
   ```

3. **Set ownership and permissions** so the SinusBot service user (usually `sinusbot`) can read it:
   ```bash
   sudo chown sinusbot:sinusbot /opt/sinusbot/scripts/youtube-auto-radio.js
   sudo chmod 644 /opt/sinusbot/scripts/youtube-auto-radio.js
   ```
   *(If `systemctl cat sinusbot` showed a different `User=` or `WorkingDirectory=`, substitute those in the commands above.)*

4. **Restart SinusBot** so it detects and loads the new script file:
   ```bash
   sudo systemctl restart sinusbot
   ```

5. **Enable the script in the SinusBot Web UI**:
   - Open your SinusBot web interface (typically `http://<server-ip>:8087`).
   - Go to **Settings → Scripts**.
   - Find **YouTube Auto Radio (!qyt)** and tick the checkbox to enable it.
   - When prompted, confirm/allow the required **`http`** module (used to fetch YouTube recommendations).
   - Adjust any options (such as lead time or seed count) if desired, and click **Save changes**.

6. **Verify it is running**:
   - Check the **Instance Log** in the SinusBot web interface (or run `sudo journalctl -u sinusbot -n 50 --no-pager`) for:
     ```text
     [AutoRadio] Loaded v1.1.0 (status: ON, mode: !qyt, search: !yts/!qyts, leadTime: 25s, ...)
     ```
   - In TeamSpeak or Discord chat, run `!radio status` and start a song with `!qyt <youtube-url>`, `!yts <song name>`, or `!qyts <song name>`.

> **Note:** No API keys are required. If you already have SinusBot's default `sinusbot-commands.js` + `command.js` enabled, `!radio`, `!yts`, and `!qyts` automatically integrate with `!help` / `!man` and coexist with `!qyt`, `!yt`, `!ytdl`, `!qytdl`, `!ytstream`, `!stop`, and `!!stop`.

### Docker on Ubuntu

If you run SinusBot in Docker on Ubuntu, place [`youtube-auto-radio.js`](./youtube-auto-radio.js) inside your host-mounted `scripts/` volume (or copy it into the container) and restart the container:

```bash
# Option A: if ./scripts is mounted from the host
curl -fsSL https://raw.githubusercontent.com/AmazingProjex/Sinusbot-radio-script/main/youtube-auto-radio.js \
  -o /path/to/sinusbot/scripts/youtube-auto-radio.js

# Option B: copy directly into a running container (replace <container> with your container name)
curl -fsSL https://raw.githubusercontent.com/AmazingProjex/Sinusbot-radio-script/main/youtube-auto-radio.js -o youtube-auto-radio.js
docker cp youtube-auto-radio.js <container>:/opt/sinusbot/scripts/youtube-auto-radio.js

# Restart the container, then enable the script in Settings -> Scripts
docker restart <container>
```

### Updating

To update to the latest version on Ubuntu (systemd), re-download the script, ensure ownership, and restart SinusBot:

```bash
sudo curl -fsSL https://raw.githubusercontent.com/AmazingProjex/Sinusbot-radio-script/main/youtube-auto-radio.js \
  -o /opt/sinusbot/scripts/youtube-auto-radio.js
sudo chown sinusbot:sinusbot /opt/sinusbot/scripts/youtube-auto-radio.js
sudo chmod 644 /opt/sinusbot/scripts/youtube-auto-radio.js
sudo systemctl restart sinusbot
```

## Chat Commands

Uses your SinusBot instance's configured command prefix (default `!`):

| Command | Description |
| --- | --- |
| `!yts <song name or URL>` | Search YouTube and play the top result immediately (`!yt` equivalent; uses `media.yt` or `media.ytdl`, with `media.ytStream` fallback) |
| `!qyts <song name or URL>` | Search YouTube and add the top result to the queue (`!qyt` equivalent; uses `media.enqueueYt` or `media.enqueueYtdl`, auto-starts if idle) |
| `!radio` / `!radio status` | Show current status (ON/OFF), queue mode (`!qyt` / `!qytdl`), live playback state, history count, lead time, and recent seed songs |
| `!radio on` | Enable Auto Radio |
| `!radio off` | Disable Auto Radio |
| `!radio next` | Immediately pick and enqueue a recommended song via `yt-dlp` |
| `!radio history` | Show the last 5 recorded songs used for recommendations |
| `!radio clear` | Clear the saved song history |

## Configuration Options

All options are editable from the SinusBot Web UI under **Settings → Scripts → YouTube Auto Radio (!qyt)**:

- **Auto Radio status on startup**: Start enabled (default) or disabled.
- **Queue method**: `!qyt` (`media.enqueueYt`, default — temp download via `yt-dlp` without saving to library) or `!qytdl` (`media.enqueueYtdl` — download, save to library, and enqueue; also switches `!yts` to `media.ytdl`).
- **YouTube search & instant play command**: Custom trigger name for the `!yt` search equivalent (default: `yts`).
- **YouTube search & queue command**: Custom trigger name for the `!qyt` search equivalent (default: `qyts`).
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