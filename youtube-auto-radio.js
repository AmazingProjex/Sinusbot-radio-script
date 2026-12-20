registerPlugin({
    name: 'YouTube Auto Radio (!qyt)',
    version: '1.1.0',
    description: 'Automatically queues related YouTube songs (using !qyt / media.enqueueYt) based on previously played songs, and adds !yts / !qyts commands to search YouTube by song name and play or queue immediately.',
    author: 'AmazingProjex',
    engine: '>= 1.0.0',
    backends: ['ts3', 'discord'],
    requiredModules: ['http'],
    vars: [
        {
            name: 'enabledByDefault',
            title: 'Auto Radio status on startup',
            type: 'select',
            options: [
                'Enabled (start active)',
                'Disabled (enable manually with !radio on)'
            ]
        },
        {
            name: 'enqueueMethod',
            title: 'Queue method (uses your configured yt-dlp binary)',
            type: 'select',
            options: [
                '!qyt - Enqueue via yt-dlp without saving permanently (recommended)',
                '!qytdl - Download, save to library, and enqueue via yt-dlp'
            ]
        },
        {
            name: 'searchPlayCommand',
            title: 'YouTube search & instant play command (!yt equivalent, default: yts)',
            type: 'string',
            placeholder: 'yts'
        },
        {
            name: 'searchQueueCommand',
            title: 'YouTube search & queue command (!qyt equivalent, default: qyts)',
            type: 'string',
            placeholder: 'qyts'
        },
        {
            name: 'leadTimeSeconds',
            title: 'Lead time before track ends to enqueue next song (seconds, default: 25 for yt-dlp)',
            type: 'number',
            placeholder: '25'
        },
        {
            name: 'seedCount',
            title: 'Number of previous songs to base recommendations on (default: 5)',
            type: 'number',
            placeholder: '5'
        },
        {
            name: 'noRepeatCount',
            title: 'Avoid repeating the last N played songs (default: 50)',
            type: 'number',
            placeholder: '50'
        },
        {
            name: 'minDurationSeconds',
            title: 'Minimum recommended song length in seconds (default: 60, filters Shorts)',
            type: 'number',
            placeholder: '60'
        },
        {
            name: 'maxDurationMinutes',
            title: 'Maximum recommended song length in minutes (default: 12, filters mixes/podcasts)',
            type: 'number',
            placeholder: '12'
        },
        {
            name: 'recommendationSource',
            title: 'Recommendation source',
            type: 'select',
            options: [
                'Auto (YouTube Music Radio -> YouTube Mix -> Watch Page)',
                'YouTube Music Radio only',
                'YouTube Mix / Related only'
            ]
        },
        {
            name: 'announceInChat',
            title: 'Announce auto-queued songs in channel chat',
            type: 'select',
            options: [
                'Yes (announce in channel chat)',
                'No (silent)'
            ]
        },
        {
            name: 'resumeOnTrackEnd',
            title: 'Safety net: also enqueue if a track finishes with an empty queue',
            type: 'select',
            options: [
                'Yes (recommended)',
                'No (only enqueue before track ends)'
            ]
        },
        {
            name: 'pauseWhenAlone',
            title: 'Pause auto-queueing when no other users are in the bot channel',
            type: 'checkbox'
        },
        {
            name: 'skipWhenPlaylistActive',
            title: 'Do not auto-queue while a SinusBot local playlist is active',
            type: 'checkbox'
        },
        {
            name: 'fallbackQueries',
            title: 'Fallback YouTube URLs or search queries (one per line, used only when history is empty)',
            type: 'multiline',
            placeholder: 'https://www.youtube.com/watch?v=...\nlofi hip hop music'
        },
        {
            name: 'debugLog',
            title: 'Enable verbose debug logging',
            type: 'checkbox'
        }
    ]
}, function (_, config, meta) {
    const engine = require('engine');
    const event = require('event');
    const media = require('media');
    const audio = require('audio');
    const backend = require('backend');
    const store = require('store');
    const http = require('http');

    // -------------------------------------------------------------------------
    // Configuration parsing with safe defaults
    // -------------------------------------------------------------------------
    function parseIntSetting(value, fallback, minVal, maxVal) {
        const parsed = parseInt(value, 10);
        if (isNaN(parsed)) {
            return fallback;
        }
        let clamped = parsed;
        if (typeof minVal === 'number' && clamped < minVal) clamped = minVal;
        if (typeof maxVal === 'number' && clamped > maxVal) clamped = maxVal;
        return clamped;
    }

    function parseCommandName(value, fallback) {
        if (typeof value !== 'string') return fallback;
        const cleaned = value.trim().replace(/^[!./]+/, '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
        return cleaned || fallback;
    }

    const SETTINGS = {
        enabledByDefault: String(config.enabledByDefault) !== '1',
        enqueueMethod: String(config.enqueueMethod) === '1' ? 'qytdl' : 'qyt',
        searchPlayCommand: parseCommandName(config.searchPlayCommand, 'yts'),
        searchQueueCommand: parseCommandName(config.searchQueueCommand, 'qyts'),
        leadTimeSeconds: parseIntSetting(config.leadTimeSeconds, 25, 5, 120),
        seedCount: parseIntSetting(config.seedCount, 5, 1, 15),
        noRepeatCount: parseIntSetting(config.noRepeatCount, 50, 5, 250),
        minDurationSeconds: parseIntSetting(config.minDurationSeconds, 60, 0, 600),
        maxDurationMinutes: parseIntSetting(config.maxDurationMinutes, 12, 1, 180),
        recommendationSource: parseIntSetting(config.recommendationSource, 0, 0, 2),
        announceInChat: String(config.announceInChat) !== '1',
        resumeOnTrackEnd: String(config.resumeOnTrackEnd) !== '1',
        pauseWhenAlone: Boolean(config.pauseWhenAlone),
        skipWhenPlaylistActive: Boolean(config.skipWhenPlaylistActive),
        fallbackQueries: typeof config.fallbackQueries === 'string'
            ? config.fallbackQueries.split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean)
            : [],
        debugLog: Boolean(config.debugLog)
    };

    if (SETTINGS.searchPlayCommand === SETTINGS.searchQueueCommand) {
        SETTINGS.searchPlayCommand = 'yts';
        SETTINGS.searchQueueCommand = 'qyts';
    }

    const POLL_INTERVAL_MS = 2000;
    const HTTP_TIMEOUT_MS = 10000;
    const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
    const MAX_CACHE_ENTRIES = 100;
    const MAX_SEED_FETCHES = 3;
    const MAX_ENQUEUE_RETRIES = 3;
    const PENDING_JOB_TIMEOUT_MS = 90000;
    const HISTORY_STORE_KEY = 'yt_auto_radio_history_v1';
    const ENABLED_STORE_KEY = 'yt_auto_radio_enabled_v1';

    const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    // -------------------------------------------------------------------------
    // Logging helpers
    // -------------------------------------------------------------------------
    function log(msg) {
        engine.log('[AutoRadio] ' + msg);
    }

    function debug(msg) {
        if (SETTINGS.debugLog) {
            engine.log('[AutoRadio:DEBUG] ' + msg);
        }
    }

    function debugTickState(msg) {
        if (msg !== lastTickDebugState) {
            lastTickDebugState = msg;
            debug('Tick: ' + msg);
        }
    }

    // -------------------------------------------------------------------------
    // Runtime state
    // -------------------------------------------------------------------------
    const storedEnabled = store.getInstance(ENABLED_STORE_KEY);
    let radioEnabled = typeof storedEnabled === 'boolean' ? storedEnabled : SETTINGS.enabledByDefault;

    /**
     * @type {Array<{videoId: string|null, url: string|null, title: string, artist: string, source: 'user'|'radio', playedAt: number}>}
     */
    let history = loadHistory();

    /** @type {Object.<string, {fetchedAt: number, items: Array<object>}>} */
    const recommendationCache = {};

    /** @type {Object.<string, number>} */
    const failedVideoIds = {};

    /** @type {Object.<string, number>} */
    const recentUserVideoIds = {};

    /** @type {Object.<string, {videoId: string, title: string, artist: string, url: string}>} */
    const radioQueuedMeta = {};

    /** @type {Object.<string, {videoId: string, title: string, artist: string, url: string}>} */
    const userRequestedMeta = {};

    /** @type {Object.<string, {jobId: string, mode: 'play'|'queue', candidate: object, candidates: Array<object>, attempt: number, query: string, reply: function, startedAt: number}>} */
    const manualSearchJobs = {};

    /** @type {Object.<string, string>} */
    const urlByTrackId = {};

    /** @type {Array<{videoId: string, url: string, ts: number}>} */
    const recentYtdlUrls = [];

    let currentTrackKey = null;
    let currentTrackStartedAt = 0;
    let enqueuedForTrackKey = null;
    let manuallyStopped = false;
    let inFlight = false;
    let pendingJob = null; // { jobId, candidate, candidates, attempt, startedAt, reason }
    let pollTimer = null;
    let resumeQueueTimer = null;
    let detectedPositionUnit = null; // null | 'ms' | 's'
    let lastPosSample = null; // { trackKey, pos, ts }
    let lastTickDebugState = '';
    let lastHttpError = '';

    // -------------------------------------------------------------------------
    // Persistence helpers
    // -------------------------------------------------------------------------
    function loadHistory() {
        try {
            const saved = store.getInstance(HISTORY_STORE_KEY);
            if (Array.isArray(saved)) {
                return saved.filter(function (entry) {
                    return entry && (entry.videoId || entry.title);
                }).slice(-Math.max(SETTINGS.noRepeatCount, 100));
            }
        } catch (err) {
            log('Failed to load history: ' + err);
        }
        return [];
    }

    function saveHistory() {
        try {
            const maxStored = Math.max(SETTINGS.noRepeatCount, 100);
            if (history.length > maxStored) {
                history = history.slice(-maxStored);
            }
            store.setInstance(HISTORY_STORE_KEY, history);
        } catch (err) {
            log('Failed to save history: ' + err);
        }
    }

    function setRadioEnabled(enabled) {
        radioEnabled = Boolean(enabled);
        try {
            store.setInstance(ENABLED_STORE_KEY, radioEnabled);
        } catch (err) {
            debug('Could not persist enabled state: ' + err);
        }
    }

    // -------------------------------------------------------------------------
    // String / URL / YouTube parsing utilities
    // -------------------------------------------------------------------------
    function stripChatWrappers(text) {
        if (!text) return '';
        return String(text)
            .replace(/\[url=([^\]]+)\][^\[]*\[\/url\]/gi, '$1')
            .replace(/\[\/?url\]/gi, '')
            .replace(/^[<("'`]+|[>)"'`.,!?]+$/g, '')
            .trim();
    }

    function extractYouTubeVideoId(input) {
        if (!input || typeof input !== 'string') return null;
        const cleaned = stripChatWrappers(input);
        const patterns = [
            /(?:https?:\/\/)?(?:www\.|m\.|music\.)?youtube\.com\/watch\?(?:[^#\s]*&)?v=([a-zA-Z0-9_-]{11})(?:[&#\s]|$)/i,
            /(?:https?:\/\/)?(?:www\.)?youtu\.be\/([a-zA-Z0-9_-]{11})(?:[?&#/\s]|$)/i,
            /(?:https?:\/\/)?(?:www\.|m\.|music\.)?youtube\.com\/(?:embed|shorts|live|v)\/([a-zA-Z0-9_-]{11})(?:[?&#/\s]|$)/i
        ];
        for (let i = 0; i < patterns.length; i++) {
            const match = cleaned.match(patterns[i]);
            if (match && match[1]) {
                return match[1];
            }
        }
        return null;
    }

    function buildWatchUrl(videoId) {
        return 'https://www.youtube.com/watch?v=' + videoId;
    }

    function normalizeTitle(title) {
        if (!title) return '';
        return String(title)
            .toLowerCase()
            .replace(/\([^)]*(official|video|audio|lyric|lyrics|hd|4k|hq|mv|visualizer|live|remaster|remastered|explicit|clean|version)[^)]*\)/gi, ' ')
            .replace(/\[[^\]]*(official|video|audio|lyric|lyrics|hd|4k|hq|mv|visualizer|live|remaster|remastered|explicit|clean|version)[^\]]*\]/gi, ' ')
            .replace(/\b(ft\.?|feat\.?|featuring)\b/gi, ' ')
            .replace(/[^a-z0-9\u00c0-\u024f\u0400-\u04ff\u3040-\u30ff\u4e00-\u9fff]+/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function parseDurationTextToSeconds(text) {
        if (!text || typeof text !== 'string') return 0;
        const trimmed = text.trim();
        if (!trimmed || /live/i.test(trimmed)) return 0;
        const parts = trimmed.split(':').map(function (p) { return parseInt(p, 10); });
        if (parts.some(isNaN)) return 0;
        if (parts.length === 2) {
            return parts[0] * 60 + parts[1];
        }
        if (parts.length === 3) {
            return parts[0] * 3600 + parts[1] * 60 + parts[2];
        }
        return 0;
    }

    function extractText(node) {
        if (!node) return '';
        if (typeof node === 'string') return node;
        if (typeof node.simpleText === 'string') return node.simpleText;
        if (typeof node.content === 'string') return node.content;
        if (Array.isArray(node.runs)) {
            return node.runs.map(function (r) { return r && r.text ? r.text : ''; }).join('');
        }
        return '';
    }

    function getClientDateStamp() {
        const now = new Date();
        const y = now.getUTCFullYear();
        const m = String(now.getUTCMonth() + 1).padStart(2, '0');
        const d = String(now.getUTCDate()).padStart(2, '0');
        return '' + y + m + d;
    }

    function getWebRemixClientVersion() {
        return '1.' + getClientDateStamp() + '.01.00';
    }

    function getWebClientVersion() {
        return '2.' + getClientDateStamp() + '.00.00';
    }

    function safeTrackCall(track, methodName) {
        if (!track || typeof track[methodName] !== 'function') return '';
        try {
            const val = track[methodName]();
            return val !== undefined && val !== null ? val : '';
        } catch (err) {
            return '';
        }
    }

    function formatTrackLabel(entry) {
        if (!entry) return 'Unknown Track';
        const title = entry.title || '';
        const artist = entry.artist || '';
        if (artist && title && title.toLowerCase().indexOf(artist.toLowerCase()) === -1) {
            return artist + ' - ' + title;
        }
        return title || entry.url || entry.videoId || 'Unknown Track';
    }

    function announce(message) {
        if (!SETTINGS.announceInChat) return;
        try {
            const channel = backend.getCurrentChannel();
            if (channel && typeof channel.chat === 'function') {
                channel.chat(message);
                return;
            }
            if (typeof backend.chat === 'function') {
                backend.chat(message);
            }
        } catch (err) {
            debug('Unable to announce in chat: ' + err);
        }
    }

    // -------------------------------------------------------------------------
    // History management
    // -------------------------------------------------------------------------
    function recordHistoryEntry(entry) {
        if (!entry || (!entry.videoId && !entry.title)) return;

        const now = Date.now();
        const videoId = entry.videoId || null;
        const title = (entry.title || '').trim();
        const artist = (entry.artist || '').trim();
        const source = entry.source === 'radio' ? 'radio' : 'user';

        // Avoid duplicating the exact same song back-to-back within 30 seconds
        const last = history.length > 0 ? history[history.length - 1] : null;
        if (last && (now - last.playedAt) < 30000) {
            const sameId = videoId && last.videoId && videoId === last.videoId;
            const sameTitle = title && last.title && normalizeTitle(title) === normalizeTitle(last.title);
            if (sameId || sameTitle) {
                if (videoId && !last.videoId) {
                    last.videoId = videoId;
                    last.url = buildWatchUrl(videoId);
                }
                if (title && !last.title) last.title = title;
                if (artist && !last.artist) last.artist = artist;
                if (source === 'user') last.source = 'user';
                saveHistory();
                return;
            }
        }

        history.push({
            videoId: videoId,
            url: videoId ? buildWatchUrl(videoId) : (entry.url || null),
            title: title,
            artist: artist,
            source: source,
            playedAt: now
        });

        saveHistory();
        debug('Recorded history (' + source + '): ' + formatTrackLabel(history[history.length - 1]) + (videoId ? ' [' + videoId + ']' : ''));
    }

    function resolveTrackMetadata(track) {
        const trackId = String(safeTrackCall(track, 'id') || '');
        let title = String(safeTrackCall(track, 'tempTitle') || safeTrackCall(track, 'title') || '').trim();
        if (!title) {
            title = String(safeTrackCall(track, 'filename') || '').replace(/\.[a-z0-9]{2,5}$/i, '').trim();
        }
        const artist = String(safeTrackCall(track, 'tempArtist') || safeTrackCall(track, 'artist') || '').trim();
        const sourceUrl = String(safeTrackCall(track, 'sourceURL') || '');
        const trackUrl = String(safeTrackCall(track, 'url') || '');

        let videoId = extractYouTubeVideoId(sourceUrl)
            || extractYouTubeVideoId(trackUrl)
            || extractYouTubeVideoId(urlByTrackId[trackId]);

        // If we already know the videoId, mark the earliest matching recentYtdlUrls entry as consumed
        if (videoId && recentYtdlUrls.length > 0) {
            for (let m = 0; m < recentYtdlUrls.length; m++) {
                if (!recentYtdlUrls[m].matched && recentYtdlUrls[m].videoId === videoId) {
                    recentYtdlUrls[m].matched = true;
                    break;
                }
            }
        }

        // Fallback: match against recent ytdl.success URLs in FIFO order if SinusBot didn't expose sourceURL
        if (!videoId && recentYtdlUrls.length > 0) {
            const cutoff = Date.now() - 30 * 60 * 1000;
            for (let i = 0; i < recentYtdlUrls.length; i++) {
                const item = recentYtdlUrls[i];
                if (item.ts >= cutoff && !item.matched && (!item.trackId || item.trackId === trackId)) {
                    videoId = item.videoId;
                    item.matched = true;
                    break;
                }
            }
        }

        let source = 'user';
        let finalTitle = title;
        let finalArtist = artist;

        if (videoId && radioQueuedMeta[videoId]) {
            source = 'radio';
            if (!finalTitle) finalTitle = radioQueuedMeta[videoId].title || '';
            if (!finalArtist) finalArtist = radioQueuedMeta[videoId].artist || '';
        } else if (videoId && (recentUserVideoIds[videoId] || userRequestedMeta[videoId])) {
            source = 'user';
            if (userRequestedMeta[videoId]) {
                if (!finalTitle) finalTitle = userRequestedMeta[videoId].title || '';
                if (!finalArtist) finalArtist = userRequestedMeta[videoId].artist || '';
            }
        }

        return {
            trackId: trackId,
            videoId: videoId,
            url: videoId ? buildWatchUrl(videoId) : (sourceUrl || trackUrl || null),
            title: finalTitle,
            artist: finalArtist,
            source: source
        };
    }

    // -------------------------------------------------------------------------
    // YouTube JSON candidate extractors (resilient recursive walkers)
    // -------------------------------------------------------------------------
    function pushUniqueCandidate(list, seen, candidate) {
        if (!candidate || !candidate.videoId) return;
        if (!/^[a-zA-Z0-9_-]{11}$/.test(candidate.videoId)) return;
        if (seen[candidate.videoId]) return;
        seen[candidate.videoId] = true;
        list.push(candidate);
    }

    function parsePlaylistPanelVideoRenderer(renderer) {
        if (!renderer || !renderer.videoId) return null;
        const title = extractText(renderer.title);
        const artist = extractText(renderer.shortBylineText) || extractText(renderer.longBylineText);
        const lengthText = extractText(renderer.lengthText);
        const durationSec = parseDurationTextToSeconds(lengthText);
        const isLive = /live/i.test(lengthText) || Boolean(renderer.badges && JSON.stringify(renderer.badges).indexOf('LIVE') !== -1);
        return {
            videoId: renderer.videoId,
            title: title,
            artist: artist,
            durationSec: durationSec,
            isLive: isLive
        };
    }

    function parseCompactOrVideoRenderer(renderer) {
        if (!renderer || !renderer.videoId) return null;
        const title = extractText(renderer.title);
        const artist = extractText(renderer.shortBylineText)
            || extractText(renderer.longBylineText)
            || extractText(renderer.ownerText);
        const lengthText = extractText(renderer.lengthText);
        let durationSec = parseDurationTextToSeconds(lengthText);
        let isLive = /live/i.test(lengthText);

        if (!durationSec && Array.isArray(renderer.thumbnailOverlays)) {
            for (let i = 0; i < renderer.thumbnailOverlays.length; i++) {
                const overlay = renderer.thumbnailOverlays[i];
                if (overlay && overlay.thumbnailOverlayTimeStatusRenderer) {
                    const style = overlay.thumbnailOverlayTimeStatusRenderer.style;
                    const text = extractText(overlay.thumbnailOverlayTimeStatusRenderer.text);
                    if (style === 'LIVE' || /live/i.test(text)) {
                        isLive = true;
                    } else if (text) {
                        durationSec = parseDurationTextToSeconds(text);
                    }
                }
            }
        }

        if (Array.isArray(renderer.badges)) {
            for (let j = 0; j < renderer.badges.length; j++) {
                const badge = renderer.badges[j];
                if (badge && badge.metadataBadgeRenderer && badge.metadataBadgeRenderer.style === 'BADGE_STYLE_TYPE_LIVE_NOW') {
                    isLive = true;
                }
            }
        }

        return {
            videoId: renderer.videoId,
            title: title,
            artist: artist,
            durationSec: durationSec,
            isLive: isLive
        };
    }

    function parseLockupViewModel(lockup) {
        if (!lockup || !lockup.contentId) return null;
        if (lockup.contentType && lockup.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') {
            return null;
        }
        const videoId = String(lockup.contentId);
        if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;

        let title = '';
        let artist = '';
        let durationSec = 0;
        let isLive = false;

        try {
            const metaVm = lockup.metadata && lockup.metadata.lockupMetadataViewModel;
            if (metaVm) {
                title = extractText(metaVm.title);
                const rows = metaVm.metadata && metaVm.metadata.contentMetadataViewModel && metaVm.metadata.contentMetadataViewModel.metadataRows;
                if (Array.isArray(rows) && rows.length > 0 && rows[0] && Array.isArray(rows[0].metadataParts) && rows[0].metadataParts[0]) {
                    artist = extractText(rows[0].metadataParts[0].text);
                }
            }
            const thumbVm = lockup.contentImage && lockup.contentImage.thumbnailViewModel;
            if (thumbVm && Array.isArray(thumbVm.overlays)) {
                for (let i = 0; i < thumbVm.overlays.length; i++) {
                    const ov = thumbVm.overlays[i];
                    const badges = ov && ov.thumbnailBottomOverlayViewModel && ov.thumbnailBottomOverlayViewModel.badges;
                    if (Array.isArray(badges)) {
                        for (let j = 0; j < badges.length; j++) {
                            const badgeText = extractText(badges[j] && badges[j].thumbnailBadgeViewModel && badges[j].thumbnailBadgeViewModel.text);
                            if (/live/i.test(badgeText)) {
                                isLive = true;
                            } else if (badgeText) {
                                const parsed = parseDurationTextToSeconds(badgeText);
                                if (parsed > 0) durationSec = parsed;
                            }
                        }
                    }
                }
            }
        } catch (err) {
            debug('Error parsing lockupViewModel: ' + err);
        }

        return {
            videoId: videoId,
            title: title,
            artist: artist,
            durationSec: durationSec,
            isLive: isLive
        };
    }

    function extractCandidatesFromTree(root, excludeVideoId) {
        const results = [];
        const seen = {};
        if (excludeVideoId) {
            seen[excludeVideoId] = true;
        }

        const stack = [root];
        let visitedNodes = 0;
        const MAX_NODES = 15000;

        while (stack.length > 0 && visitedNodes < MAX_NODES) {
            const node = stack.pop();
            visitedNodes++;
            if (!node || typeof node !== 'object') continue;

            if (Array.isArray(node)) {
                for (let i = node.length - 1; i >= 0; i--) {
                    stack.push(node[i]);
                }
                continue;
            }

            if (node.playlistPanelVideoRenderer) {
                pushUniqueCandidate(results, seen, parsePlaylistPanelVideoRenderer(node.playlistPanelVideoRenderer));
            }
            if (node.playlistPanelVideoWrapperRenderer && node.playlistPanelVideoWrapperRenderer.primaryRenderer && node.playlistPanelVideoWrapperRenderer.primaryRenderer.playlistPanelVideoRenderer) {
                pushUniqueCandidate(results, seen, parsePlaylistPanelVideoRenderer(node.playlistPanelVideoWrapperRenderer.primaryRenderer.playlistPanelVideoRenderer));
            }
            if (node.compactVideoRenderer) {
                pushUniqueCandidate(results, seen, parseCompactOrVideoRenderer(node.compactVideoRenderer));
            }
            if (node.videoRenderer) {
                pushUniqueCandidate(results, seen, parseCompactOrVideoRenderer(node.videoRenderer));
            }
            if (node.lockupViewModel) {
                pushUniqueCandidate(results, seen, parseLockupViewModel(node.lockupViewModel));
            }

            const keys = Object.keys(node);
            for (let k = keys.length - 1; k >= 0; k--) {
                const key = keys[k];
                // Skip giant irrelevant subtrees to stay fast in SinusBot V8
                if (key === 'playlistPanelVideoRenderer' || key === 'compactVideoRenderer' || key === 'videoRenderer' || key === 'lockupViewModel' || key === 'trackingParams' || key === 'loggingDirectives' || key === 'responseContext') {
                    continue;
                }
                const child = node[key];
                if (child && typeof child === 'object') {
                    stack.push(child);
                }
            }
        }

        return results;
    }

    function extractJsonObjectAt(str, startIndex) {
        let i = startIndex;
        while (i < str.length && str[i] !== '{') {
            if (!/\s/.test(str[i])) return null;
            i++;
        }
        if (i >= str.length) return null;

        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let pos = i; pos < str.length; pos++) {
            const ch = str[pos];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }
            if (ch === '"') {
                inString = true;
            } else if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    return str.slice(i, pos + 1);
                }
            }
        }
        return null;
    }

    function extractYtInitialDataFromHtml(html) {
        if (!html || typeof html !== 'string') return null;
        const markers = [
            'var ytInitialData = ',
            'window["ytInitialData"] = ',
            'ytInitialData = '
        ];
        for (let i = 0; i < markers.length; i++) {
            const idx = html.indexOf(markers[i]);
            if (idx === -1) continue;
            const jsonText = extractJsonObjectAt(html, idx + markers[i].length);
            if (!jsonText) continue;
            try {
                return JSON.parse(jsonText);
            } catch (err) {
                debug('Failed parsing ytInitialData with marker ' + i + ': ' + err);
            }
        }
        return null;
    }

    // -------------------------------------------------------------------------
    // YouTube HTTP clients (no API key required)
    // -------------------------------------------------------------------------
    function postJson(url, payload, extraHeaders, callback) {
        const body = JSON.stringify(payload);
        const headers = {
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
            'Accept-Language': 'en-US,en;q=0.9'
        };
        if (extraHeaders) {
            const keys = Object.keys(extraHeaders);
            for (let i = 0; i < keys.length; i++) {
                headers[keys[i]] = extraHeaders[keys[i]];
            }
        }

        http.simpleRequest({
            method: 'POST',
            url: url,
            timeout: HTTP_TIMEOUT_MS,
            body: body,
            headers: headers
        }, function (error, response) {
            if (error) {
                callback(new Error('HTTP error: ' + error), null);
                return;
            }
            if (!response || response.statusCode < 200 || response.statusCode >= 300) {
                callback(new Error('HTTP status ' + (response ? response.statusCode : 'unknown')), null);
                return;
            }
            try {
                const text = response.data ? response.data.toString() : '';
                const parsed = JSON.parse(text);
                callback(null, parsed);
            } catch (err) {
                callback(new Error('Invalid JSON response: ' + err.message), null);
            }
        });
    }

    function fetchYouTubeMusicRadio(videoId, callback) {
        const payload = {
            context: {
                client: {
                    clientName: 'WEB_REMIX',
                    clientVersion: getWebRemixClientVersion(),
                    hl: 'en',
                    gl: 'US'
                }
            },
            videoId: videoId,
            playlistId: 'RDAMVM' + videoId,
            isAudioOnly: true
        };

        postJson(
            'https://music.youtube.com/youtubei/v1/next?prettyPrint=false',
            payload,
            {
                'Origin': 'https://music.youtube.com',
                'Referer': 'https://music.youtube.com/watch?v=' + videoId + '&list=RDAMVM' + videoId
            },
            function (err, data) {
                if (err || !data) {
                    const msg = err ? err.message : 'empty';
                    lastHttpError = 'YTM radio: ' + msg;
                    debug('YTM radio failed for ' + videoId + ': ' + msg);
                    callback([]);
                    return;
                }
                const items = extractCandidatesFromTree(data, videoId);
                if (items.length > 0) lastHttpError = '';
                debug('YTM radio returned ' + items.length + ' candidates for ' + videoId);
                callback(items);
            }
        );
    }

    function fetchYouTubeWebNext(videoId, callback) {
        const payload = {
            context: {
                client: {
                    clientName: 'WEB',
                    clientVersion: getWebClientVersion(),
                    hl: 'en',
                    gl: 'US'
                }
            },
            videoId: videoId,
            playlistId: 'RD' + videoId
        };

        postJson(
            'https://www.youtube.com/youtubei/v1/next?prettyPrint=false',
            payload,
            {
                'Origin': 'https://www.youtube.com',
                'Referer': 'https://www.youtube.com/watch?v=' + videoId
            },
            function (err, data) {
                if (err || !data) {
                    const msg = err ? err.message : 'empty';
                    lastHttpError = 'YT web next: ' + msg;
                    debug('YT web next failed for ' + videoId + ': ' + msg);
                    callback([]);
                    return;
                }
                const items = extractCandidatesFromTree(data, videoId);
                if (items.length > 0) lastHttpError = '';
                debug('YT web next returned ' + items.length + ' candidates for ' + videoId);
                callback(items);
            }
        );
    }

    function fetchYouTubeWatchPageRelated(videoId, callback) {
        http.simpleRequest({
            method: 'GET',
            url: 'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId) + '&hl=en',
            timeout: HTTP_TIMEOUT_MS,
            headers: {
                'User-Agent': USER_AGENT,
                'Accept-Language': 'en-US,en;q=0.9',
                'Cookie': 'CONSENT=YES+cb.20210328-17-p0.en+FX+667'
            }
        }, function (error, response) {
            if (error || !response || response.statusCode !== 200) {
                const msg = error || ('status ' + (response && response.statusCode));
                lastHttpError = 'Watch page: ' + msg;
                debug('Watch page fetch failed for ' + videoId + ': ' + msg);
                callback([]);
                return;
            }
            const html = response.data ? response.data.toString() : '';
            const initialData = extractYtInitialDataFromHtml(html);
            if (!initialData) {
                lastHttpError = 'Watch page: could not parse ytInitialData';
                debug('Could not parse ytInitialData for ' + videoId);
                callback([]);
                return;
            }
            const items = extractCandidatesFromTree(initialData, videoId);
            if (items.length > 0) lastHttpError = '';
            debug('Watch page returned ' + items.length + ' candidates for ' + videoId);
            callback(items);
        });
    }

    function searchYouTube(query, callback) {
        if (!query || !query.trim()) {
            callback([]);
            return;
        }

        const payload = {
            context: {
                client: {
                    clientName: 'WEB',
                    clientVersion: getWebClientVersion(),
                    hl: 'en',
                    gl: 'US'
                }
            },
            query: query.trim()
        };

        postJson(
            'https://www.youtube.com/youtubei/v1/search?prettyPrint=false',
            payload,
            {
                'Origin': 'https://www.youtube.com',
                'Referer': 'https://www.youtube.com/'
            },
            function (err, data) {
                if (err || !data) {
                    const msg = err ? err.message : 'empty';
                    lastHttpError = 'Search: ' + msg;
                    debug('YouTube search failed for "' + query + '": ' + msg);
                    callback([]);
                    return;
                }
                const items = extractCandidatesFromTree(data, null);
                if (items.length > 0) lastHttpError = '';
                debug('YouTube search returned ' + items.length + ' results for "' + query + '"');
                callback(items);
            }
        );
    }

    function cacheRecommendations(videoId, items) {
        const keys = Object.keys(recommendationCache);
        if (keys.length >= MAX_CACHE_ENTRIES) {
            // Evict oldest entry
            let oldestKey = keys[0];
            for (let i = 1; i < keys.length; i++) {
                if (recommendationCache[keys[i]].fetchedAt < recommendationCache[oldestKey].fetchedAt) {
                    oldestKey = keys[i];
                }
            }
            delete recommendationCache[oldestKey];
        }
        recommendationCache[videoId] = {
            fetchedAt: Date.now(),
            items: items
        };
    }

    function getRecommendationsForVideoId(videoId, callback) {
        const cached = recommendationCache[videoId];
        if (cached && (Date.now() - cached.fetchedAt) < CACHE_TTL_MS && cached.items.length > 0) {
            debug('Using cached recommendations for ' + videoId + ' (' + cached.items.length + ' items)');
            callback(cached.items);
            return;
        }

        function finish(items) {
            if (items && items.length > 0) {
                cacheRecommendations(videoId, items);
            }
            callback(items || []);
        }

        // Source mode 1: YouTube Music Radio only
        if (SETTINGS.recommendationSource === 1) {
            fetchYouTubeMusicRadio(videoId, finish);
            return;
        }

        // Source mode 2: YouTube Mix / Related only
        if (SETTINGS.recommendationSource === 2) {
            fetchYouTubeWebNext(videoId, function (webItems) {
                if (webItems.length > 0) {
                    finish(webItems);
                } else {
                    fetchYouTubeWatchPageRelated(videoId, finish);
                }
            });
            return;
        }

        // Source mode 0 (Auto): YouTube Music Radio -> YouTube Web Mix -> Watch Page HTML
        fetchYouTubeMusicRadio(videoId, function (ytmItems) {
            if (ytmItems.length >= 3) {
                finish(ytmItems);
                return;
            }
            fetchYouTubeWebNext(videoId, function (webItems) {
                const merged = mergeCandidateLists(ytmItems, webItems);
                if (merged.length > 0) {
                    finish(merged);
                    return;
                }
                fetchYouTubeWatchPageRelated(videoId, finish);
            });
        });
    }

    function mergeCandidateLists(primary, secondary) {
        const seen = {};
        const merged = [];
        const lists = [primary || [], secondary || []];
        for (let i = 0; i < lists.length; i++) {
            for (let j = 0; j < lists[i].length; j++) {
                const item = lists[i][j];
                if (item && item.videoId && !seen[item.videoId]) {
                    seen[item.videoId] = true;
                    merged.push(item);
                }
            }
        }
        return merged;
    }

    // -------------------------------------------------------------------------
    // Multi-seed recommendation engine (based on previous songs)
    // -------------------------------------------------------------------------
    function selectSeedEntries() {
        if (history.length === 0) return [];

        const recentSlice = history.slice(-Math.max(SETTINGS.seedCount * 2, 10)).reverse();
        const chosen = [];
        const seenKeys = {};

        for (let i = 0; i < recentSlice.length && chosen.length < SETTINGS.seedCount; i++) {
            const entry = recentSlice[i];
            const key = entry.videoId || normalizeTitle(entry.title);
            if (!key || seenKeys[key]) continue;
            seenKeys[key] = true;
            chosen.push(entry);
        }

        return chosen;
    }

    function resolveSeedsToVideoIds(seeds, callback) {
        const resolved = [];
        const toResolve = seeds.slice(0, MAX_SEED_FETCHES);
        if (toResolve.length === 0) {
            callback([]);
            return;
        }

        let remaining = toResolve.length;

        function doneOne() {
            remaining--;
            if (remaining === 0) {
                callback(resolved);
            }
        }

        for (let i = 0; i < toResolve.length; i++) {
            (function (seed, seedIndex) {
                if (seed.videoId) {
                    resolved.push({
                        videoId: seed.videoId,
                        source: seed.source,
                        recencyIndex: seedIndex
                    });
                    doneOne();
                    return;
                }

                const query = ((seed.artist ? seed.artist + ' ' : '') + (seed.title || '')).trim();
                if (!query) {
                    doneOne();
                    return;
                }

                searchYouTube(query, function (results) {
                    const match = results.find(function (item) {
                        return item && item.videoId && !item.isLive;
                    });
                    if (match) {
                        seed.videoId = match.videoId;
                        seed.url = buildWatchUrl(match.videoId);
                        saveHistory();
                        resolved.push({
                            videoId: match.videoId,
                            source: seed.source,
                            recencyIndex: seedIndex
                        });
                    }
                    doneOne();
                });
            })(toResolve[i], i);
        }
    }

    function buildExclusionSets() {
        const excludedIds = {};
        const excludedTitles = {};

        // Exclude recent history
        const recentHistory = history.slice(-SETTINGS.noRepeatCount);
        for (let i = 0; i < recentHistory.length; i++) {
            if (recentHistory[i].videoId) {
                excludedIds[recentHistory[i].videoId] = true;
            }
            const norm = normalizeTitle(recentHistory[i].title);
            if (norm) excludedTitles[norm] = true;
        }

        // Exclude currently playing track
        const current = media.getCurrentTrack();
        if (current) {
            const curId = extractYouTubeVideoId(safeTrackCall(current, 'sourceURL'))
                || extractYouTubeVideoId(safeTrackCall(current, 'url'));
            if (curId) excludedIds[curId] = true;
            const curTitle = normalizeTitle(safeTrackCall(current, 'tempTitle') || safeTrackCall(current, 'title'));
            if (curTitle) excludedTitles[curTitle] = true;
        }

        // Exclude anything already in the queue
        const queue = media.getQueue() || [];
        for (let j = 0; j < queue.length; j++) {
            const qId = extractYouTubeVideoId(safeTrackCall(queue[j], 'sourceURL'))
                || extractYouTubeVideoId(safeTrackCall(queue[j], 'url'));
            if (qId) excludedIds[qId] = true;
            const qTitle = normalizeTitle(safeTrackCall(queue[j], 'tempTitle') || safeTrackCall(queue[j], 'title'));
            if (qTitle) excludedTitles[qTitle] = true;
        }

        // Exclude failed video IDs from this session
        const failedKeys = Object.keys(failedVideoIds);
        for (let k = 0; k < failedKeys.length; k++) {
            excludedIds[failedKeys[k]] = true;
        }

        return { excludedIds: excludedIds, excludedTitles: excludedTitles };
    }

    function passesFilters(candidate, exclusions) {
        if (!candidate || !candidate.videoId) return false;
        if (exclusions.excludedIds[candidate.videoId]) return false;
        if (candidate.isLive) return false;

        const normTitle = normalizeTitle(candidate.title);
        if (normTitle && exclusions.excludedTitles[normTitle]) return false;

        if (candidate.durationSec && candidate.durationSec > 0) {
            if (SETTINGS.minDurationSeconds > 0 && candidate.durationSec < SETTINGS.minDurationSeconds) {
                return false;
            }
            const maxSec = SETTINGS.maxDurationMinutes * 60;
            if (maxSec > 0 && candidate.durationSec > maxSec) {
                return false;
            }
        }

        return true;
    }

    function rankCandidatesFromSeeds(seedResults) {
        const exclusions = buildExclusionSets();
        const scoreMap = {};

        for (let s = 0; s < seedResults.length; s++) {
            const seedInfo = seedResults[s].seed;
            const items = seedResults[s].items || [];
            const recencyWeight = Math.pow(0.82, seedInfo.recencyIndex);
            const sourceMultiplier = seedInfo.source === 'user' ? 1.35 : 1.0;
            const seedWeight = recencyWeight * sourceMultiplier;

            for (let rank = 0; rank < items.length; rank++) {
                const item = items[rank];
                if (!passesFilters(item, exclusions)) continue;

                const rankWeight = 1 / (1 + rank * 0.15);
                const contribution = seedWeight * rankWeight;

                if (!scoreMap[item.videoId]) {
                    scoreMap[item.videoId] = {
                        candidate: item,
                        score: contribution,
                        appearances: 1
                    };
                } else {
                    scoreMap[item.videoId].score += contribution;
                    scoreMap[item.videoId].appearances += 1;
                    // Fill missing metadata if this occurrence had richer fields
                    if (!scoreMap[item.videoId].candidate.artist && item.artist) {
                        scoreMap[item.videoId].candidate.artist = item.artist;
                    }
                    if (!scoreMap[item.videoId].candidate.durationSec && item.durationSec) {
                        scoreMap[item.videoId].candidate.durationSec = item.durationSec;
                    }
                }
            }
        }

        const ranked = Object.keys(scoreMap).map(function (id) {
            const entry = scoreMap[id];
            // Consensus bonus for songs recommended by multiple previous tracks
            const consensusBonus = (entry.appearances - 1) * 1.25;
            return {
                candidate: entry.candidate,
                score: entry.score + consensusBonus,
                appearances: entry.appearances
            };
        });

        ranked.sort(function (a, b) {
            return b.score - a.score;
        });

        // Add mild variety by weighted-shuffling the top 5 candidates into order
        return selectVariedOrder(ranked.map(function (r) { return r.candidate; }), 5);
    }

    function selectVariedOrder(candidates, topN) {
        if (candidates.length <= 1) return candidates;
        const limit = Math.min(topN, candidates.length);
        const topPool = candidates.slice(0, limit);
        const rest = candidates.slice(limit);

        // Pick first item with higher weight toward top-ranked candidates
        const weights = [];
        let totalWeight = 0;
        for (let i = 0; i < topPool.length; i++) {
            const w = topPool.length - i;
            weights.push(w);
            totalWeight += w;
        }

        let roll = Math.random() * totalWeight;
        let pickIdx = 0;
        for (let j = 0; j < weights.length; j++) {
            roll -= weights[j];
            if (roll <= 0) {
                pickIdx = j;
                break;
            }
        }

        const picked = topPool.splice(pickIdx, 1)[0];
        return [picked].concat(topPool).concat(rest);
    }

    function resolveFallbackCandidate(callback) {
        if (SETTINGS.fallbackQueries.length === 0) {
            callback([]);
            return;
        }

        const pick = SETTINGS.fallbackQueries[Math.floor(Math.random() * SETTINGS.fallbackQueries.length)];
        const directId = extractYouTubeVideoId(pick);
        if (directId) {
            callback([{
                videoId: directId,
                title: 'Fallback track (' + directId + ')',
                artist: '',
                durationSec: 0,
                isLive: false
            }]);
            return;
        }

        const exclusions = buildExclusionSets();
        searchYouTube(pick, function (results) {
            const filtered = results.filter(function (item) {
                return passesFilters(item, exclusions);
            });
            callback(filtered);
        });
    }

    function findNextCandidates(callback) {
        const seeds = selectSeedEntries();
        if (seeds.length === 0) {
            debug('No song history yet; checking fallback queries.');
            resolveFallbackCandidate(callback);
            return;
        }

        resolveSeedsToVideoIds(seeds, function (resolvedSeeds) {
            if (resolvedSeeds.length === 0) {
                debug('Could not resolve any history seeds to YouTube video IDs.');
                resolveFallbackCandidate(callback);
                return;
            }

            const seedResults = [];
            let remaining = resolvedSeeds.length;

            for (let i = 0; i < resolvedSeeds.length; i++) {
                (function (seedInfo) {
                    getRecommendationsForVideoId(seedInfo.videoId, function (items) {
                        seedResults.push({ seed: seedInfo, items: items });
                        remaining--;
                        if (remaining === 0) {
                            const ranked = rankCandidatesFromSeeds(seedResults);
                            if (ranked.length > 0) {
                                callback(ranked);
                                return;
                            }
                            // If everything was filtered out (e.g. small catalog), try fallback queries
                            resolveFallbackCandidate(callback);
                        }
                    });
                })(resolvedSeeds[i]);
            }
        });
    }

    // -------------------------------------------------------------------------
    // Enqueueing via media.enqueueYt (!qyt) with retry on ytdl.error
    // -------------------------------------------------------------------------
    function enqueueCandidateList(candidates, attempt, reason) {
        if (!candidates || candidates.length === 0) {
            log(
                'No eligible YouTube recommendations found ('
                + reason
                + ', history=' + history.length
                + (lastHttpError ? ', lastError=' + lastHttpError : '')
                + ').'
            );
            inFlight = false;
            pendingJob = null;
            return;
        }

        if (attempt > MAX_ENQUEUE_RETRIES) {
            log('Reached max enqueue retries (' + MAX_ENQUEUE_RETRIES + '); giving up for this cycle.');
            inFlight = false;
            pendingJob = null;
            return;
        }

        const candidate = candidates[0];
        const remainingCandidates = candidates.slice(1);
        const url = buildWatchUrl(candidate.videoId);

        log('Queueing recommended song (' + reason + ', attempt ' + attempt + '): ' + formatTrackLabel(candidate) + ' [' + url + ']');

        radioQueuedMeta[candidate.videoId] = {
            videoId: candidate.videoId,
            title: candidate.title || '',
            artist: candidate.artist || '',
            url: url
        };

        const useYtdlSave = SETTINGS.enqueueMethod === 'qytdl' && typeof media.enqueueYtdl === 'function';
        const methodName = useYtdlSave ? 'media.enqueueYtdl' : 'media.enqueueYt';

        let jobId;
        try {
            jobId = useYtdlSave ? media.enqueueYtdl(url) : media.enqueueYt(url);
        } catch (err) {
            log(methodName + ' failed synchronously: ' + err);
            failedVideoIds[candidate.videoId] = Date.now();
            enqueueCandidateList(remainingCandidates, attempt + 1, reason);
            return;
        }

        if (!jobId) {
            log(methodName + ' returned empty jobId for ' + url + '; trying next candidate.');
            failedVideoIds[candidate.videoId] = Date.now();
            enqueueCandidateList(remainingCandidates, attempt + 1, reason);
            return;
        }

        pendingJob = {
            jobId: String(jobId),
            candidate: candidate,
            candidates: remainingCandidates,
            attempt: attempt,
            startedAt: Date.now(),
            reason: reason
        };
        inFlight = false;
    }

    function triggerAutoEnqueue(reason) {
        if (inFlight || pendingJob) {
            debug('Skip trigger (' + reason + '): enqueue already in progress.');
            return;
        }

        inFlight = true;
        lastHttpError = '';
        debug('Finding next recommendation (' + reason + ') based on ' + history.length + ' played song(s)...');

        findNextCandidates(function (candidates) {
            if (!radioEnabled && reason !== 'manual-next') {
                inFlight = false;
                return;
            }
            if (manuallyStopped && reason !== 'manual-next') {
                inFlight = false;
                return;
            }
            // Re-check queue unless user manually requested !radio next
            const queue = media.getQueue() || [];
            if (reason !== 'manual-next' && queue.length > 0) {
                debug('Queue is no longer empty (' + queue.length + ' track(s)); cancelling auto-enqueue.');
                inFlight = false;
                return;
            }
            enqueueCandidateList(candidates, 1, reason);
        });
    }

    // -------------------------------------------------------------------------
    // Playback monitoring (pre-end check)
    // -------------------------------------------------------------------------
    function isBotAloneInChannel() {
        try {
            const ch = backend.getCurrentChannel();
            if (!ch || typeof ch.getClientCount !== 'function') return false;
            return ch.getClientCount() <= 1;
        } catch (err) {
            return false;
        }
    }

    function hasActivePlaylist() {
        try {
            if (typeof media.getActivePlaylist !== 'function') return false;
            return Boolean(media.getActivePlaylist());
        } catch (err) {
            return false;
        }
    }

    function normalizeTrackPositionMs(rawPos, durationMs, updateSample) {
        const pos = Number(rawPos || 0);
        if (isNaN(pos) || pos <= 0) {
            return 0;
        }

        const now = Date.now();
        if (updateSample !== false) {
            if (lastPosSample && lastPosSample.trackKey === currentTrackKey) {
                const deltaPos = pos - lastPosSample.pos;
                const deltaWallMs = now - lastPosSample.ts;
                if (deltaPos > 0 && deltaWallMs >= 1000) {
                    const ratePerSec = deltaPos / (deltaWallMs / 1000);
                    if (ratePerSec < 20) {
                        if (detectedPositionUnit !== 's') {
                            debug('Detected audio.getTrackPosition() unit: seconds');
                        }
                        detectedPositionUnit = 's';
                    } else if (ratePerSec >= 100) {
                        if (detectedPositionUnit !== 'ms') {
                            debug('Detected audio.getTrackPosition() unit: milliseconds');
                        }
                        detectedPositionUnit = 'ms';
                    }
                }
            }
            lastPosSample = { trackKey: currentTrackKey, pos: pos, ts: now };
        }

        if (detectedPositionUnit === 's') {
            return pos * 1000;
        }
        if (detectedPositionUnit === 'ms') {
            return pos;
        }

        // Heuristic fallback before two samples are observed
        if (durationMs >= 10000 && pos < 1000 && (now - currentTrackStartedAt) >= 4000) {
            return pos * 1000;
        }
        return pos;
    }

    function checkPlaybackTick() {
        // Clear stale pending jobs in case ytdl never emitted an event
        const now = Date.now();
        if (pendingJob && (now - pendingJob.startedAt) > PENDING_JOB_TIMEOUT_MS) {
            debug('Pending yt-dlp job ' + pendingJob.jobId + ' timed out; clearing lock.');
            pendingJob = null;
        }
        const searchJobIds = Object.keys(manualSearchJobs);
        for (let s = 0; s < searchJobIds.length; s++) {
            const jid = searchJobIds[s];
            if (manualSearchJobs[jid] && (now - manualSearchJobs[jid].startedAt) > PENDING_JOB_TIMEOUT_MS) {
                debug('Manual search yt-dlp job ' + jid + ' timed out; clearing.');
                delete manualSearchJobs[jid];
            }
        }

        if (!radioEnabled || manuallyStopped || inFlight || pendingJob) {
            return;
        }

        if (SETTINGS.pauseWhenAlone && isBotAloneInChannel()) {
            debugTickState('paused because bot is alone in channel');
            return;
        }

        if (SETTINGS.skipWhenPlaylistActive && hasActivePlaylist()) {
            debugTickState('skipped because a local playlist is active');
            return;
        }

        if (!audio.isPlaying()) {
            return;
        }

        if (typeof audio.isRepeat === 'function' && audio.isRepeat()) {
            debugTickState('skipped because repeat mode is enabled');
            return;
        }

        const queue = media.getQueue() || [];
        if (queue.length > 0) {
            debugTickState('queue has ' + queue.length + ' track(s); waiting');
            return;
        }

        const track = media.getCurrentTrack();
        if (!track) {
            return;
        }

        if (!currentTrackKey) {
            currentTrackKey = String(safeTrackCall(track, 'id') || safeTrackCall(track, 'title') || 'track') + ':' + Date.now();
            currentTrackStartedAt = Date.now();
        }

        if (enqueuedForTrackKey === currentTrackKey) {
            return;
        }

        const durationMs = Number(safeTrackCall(track, 'duration') || 0);
        if (durationMs <= 0) {
            debugTickState('track duration is 0 (will rely on trackEnd)');
            return;
        }

        const posMs = normalizeTrackPositionMs(audio.getTrackPosition(), durationMs, true);
        // Wait briefly after track start so short clips or initial metadata settles
        const minElapsedMs = Math.min(3000, Math.floor(durationMs * 0.2));
        if (posMs < minElapsedMs) {
            debugTickState('waiting for track start settle (' + Math.round(posMs / 1000) + 's/' + Math.round(durationMs / 1000) + 's)');
            return;
        }

        const remainingSec = (durationMs - posMs) / 1000;
        if (remainingSec <= SETTINGS.leadTimeSeconds && remainingSec >= -2) {
            debug('Current track has ' + remainingSec.toFixed(1) + 's remaining and queue is empty -> auto-queueing.');
            enqueuedForTrackKey = currentTrackKey;
            triggerAutoEnqueue('pre-end');
        } else {
            const bucketSec = Math.floor(remainingSec / 10) * 10;
            const titleLabel = String(safeTrackCall(track, 'tempTitle') || safeTrackCall(track, 'title') || 'track');
            debugTickState('playing "' + titleLabel + '" (~' + bucketSec + 's left, queue=0)');
        }
    }

    function clearResumeQueueTimer() {
        if (resumeQueueTimer && typeof clearTimeout === 'function') {
            clearTimeout(resumeQueueTimer);
        }
        resumeQueueTimer = null;
    }

    function tryResumeQueueIfStopped(sourceLabel) {
        if (!audio.isPlaying() && !manuallyStopped) {
            const queue = media.getQueue() || [];
            if (queue.length > 0 && typeof media.playQueueNext === 'function') {
                debug('Playback stopped (' + sourceLabel + '); calling media.playQueueNext().');
                media.playQueueNext();
                return true;
            }
        }
        return false;
    }

    // -------------------------------------------------------------------------
    // SinusBot event listeners
    // -------------------------------------------------------------------------
    event.on('connect', function () {
        debug('Connected to server; AutoRadio is active (status: ' + (radioEnabled ? 'ON' : 'OFF') + ').');
    });

    event.on('track', function (track) {
        manuallyStopped = false;
        clearResumeQueueTimer();
        lastPosSample = null;
        lastTickDebugState = '';
        currentTrackStartedAt = Date.now();
        currentTrackKey = String(safeTrackCall(track, 'id') || safeTrackCall(track, 'title') || 'track') + ':' + currentTrackStartedAt;
        enqueuedForTrackKey = null;

        const metaInfo = resolveTrackMetadata(track);
        debug('track started: title="' + metaInfo.title + '", videoId=' + (metaInfo.videoId || 'none') + ', durationMs=' + safeTrackCall(track, 'duration'));
        recordHistoryEntry(metaInfo);
    });

    event.on('trackInfo', function (track) {
        if (!track) return;
        const metaInfo = resolveTrackMetadata(track);
        if (metaInfo.title) {
            recordHistoryEntry(metaInfo);
        }
    });

    event.on('trackEnd', function (track) {
        if (!SETTINGS.resumeOnTrackEnd) return;
        if (!radioEnabled) {
            debug('trackEnd ignored: AutoRadio is OFF.');
            return;
        }
        if (manuallyStopped) {
            debug('trackEnd ignored: playback was manually stopped.');
            return;
        }
        if (inFlight || pendingJob) {
            debug('trackEnd ignored: recommendation/download already in progress.');
            return;
        }
        if (SETTINGS.pauseWhenAlone && isBotAloneInChannel()) {
            debug('trackEnd ignored: bot is alone in channel.');
            return;
        }
        if (SETTINGS.skipWhenPlaylistActive && hasActivePlaylist()) {
            debug('trackEnd ignored: local playlist is active.');
            return;
        }
        if (typeof audio.isRepeat === 'function' && audio.isRepeat()) {
            debug('trackEnd ignored: repeat mode is enabled.');
            return;
        }

        // If we already enqueued for this track before it ended, let SinusBot play the queued track
        if (currentTrackKey && enqueuedForTrackKey === currentTrackKey) {
            debug('trackEnd ignored: already enqueued next track for current track.');
            return;
        }

        const queue = media.getQueue() || [];
        if (queue.length > 0) {
            debug('trackEnd ignored: queue has ' + queue.length + ' track(s).');
            return;
        }

        // Ignore tracks that ended almost immediately (e.g. instant stop/error) unless history exists
        if (history.length === 0 && SETTINGS.fallbackQueries.length === 0) {
            debug('trackEnd ignored: no history and no fallbackQueries.');
            return;
        }

        debug('Track ended with empty queue; triggering safety-net auto-enqueue.');
        enqueuedForTrackKey = currentTrackKey || ('ended:' + Date.now());
        triggerAutoEnqueue('track-end');
    });

    event.on('ytdl.success', function (ev) {
        if (!ev) return;
        const videoId = extractYouTubeVideoId(ev.url);
        const evTrackId = ev.trackId ? String(ev.trackId) : null;
        debug('ytdl.success: jobId=' + ev.jobId + ', url=' + ev.url + ', trackId=' + (evTrackId || 'none'));

        if (evTrackId && ev.url) {
            urlByTrackId[evTrackId] = ev.url;
        }
        if (videoId) {
            recentYtdlUrls.push({
                videoId: videoId,
                trackId: evTrackId,
                url: ev.url,
                ts: Date.now(),
                matched: false
            });
            if (recentYtdlUrls.length > 30) {
                recentYtdlUrls.shift();
            }
        }

        const jobKey = ev.jobId !== undefined && ev.jobId !== null ? String(ev.jobId) : '';
        const searchJob = jobKey ? manualSearchJobs[jobKey] : null;
        if (searchJob) {
            delete manualSearchJobs[jobKey];
            log('Search ' + searchJob.mode + ' ready: ' + formatTrackLabel(searchJob.candidate));
            if (searchJob.mode === 'queue') {
                if (!tryResumeQueueIfStopped('search ytdl.success immediate') && !audio.isPlaying() && !manuallyStopped && typeof setTimeout === 'function') {
                    clearResumeQueueTimer();
                    resumeQueueTimer = setTimeout(function () {
                        resumeQueueTimer = null;
                        tryResumeQueueIfStopped('search ytdl.success delayed');
                    }, 1500);
                }
            }
            if (videoId) {
                recentUserVideoIds[videoId] = Date.now();
                const current = media.getCurrentTrack();
                const currentId = current ? String(safeTrackCall(current, 'id') || '') : '';
                if (evTrackId && currentId && evTrackId === currentId && history.length > 0 && !history[history.length - 1].videoId) {
                    history[history.length - 1].videoId = videoId;
                    history[history.length - 1].url = buildWatchUrl(videoId);
                    saveHistory();
                }
            }
            return;
        }

        if (pendingJob && jobKey === pendingJob.jobId) {
            const finishedJob = pendingJob;
            pendingJob = null;

            const label = formatTrackLabel(finishedJob.candidate);
            log('Successfully queued via !' + SETTINGS.enqueueMethod + ': ' + label);
            announce('[AutoRadio] Queued next song: ' + label + ' (' + buildWatchUrl(finishedJob.candidate.videoId) + ')');

            // If playback already stopped while yt-dlp was fetching, start the queued song
            // (and schedule a short delayed re-check in case SinusBot inserts into queue right after ytdl.success)
            if (!tryResumeQueueIfStopped('ytdl.success immediate') && !audio.isPlaying() && !manuallyStopped && typeof setTimeout === 'function') {
                clearResumeQueueTimer();
                resumeQueueTimer = setTimeout(function () {
                    resumeQueueTimer = null;
                    tryResumeQueueIfStopped('ytdl.success delayed');
                }, 1500);
            }
            return;
        }

        // User/web-UI requested YouTube download
        if (videoId) {
            recentUserVideoIds[videoId] = Date.now();
            const current = media.getCurrentTrack();
            const currentId = current ? String(safeTrackCall(current, 'id') || '') : '';
            if (evTrackId && currentId && evTrackId === currentId && history.length > 0 && !history[history.length - 1].videoId) {
                history[history.length - 1].videoId = videoId;
                history[history.length - 1].url = buildWatchUrl(videoId);
                saveHistory();
            }
        }
    });

    event.on('ytdl.error', function (ev, message) {
        if (!ev) {
            return;
        }

        const jobKey = ev.jobId !== undefined && ev.jobId !== null ? String(ev.jobId) : '';
        const searchJob = jobKey ? manualSearchJobs[jobKey] : null;
        if (searchJob) {
            delete manualSearchJobs[jobKey];
            const failedUrl = buildWatchUrl(searchJob.candidate.videoId);
            log('yt-dlp failed for search ' + searchJob.mode + ' ' + failedUrl + ': ' + (message || 'unknown error'));
            failedVideoIds[searchJob.candidate.videoId] = Date.now();

            if (searchJob.mode === 'play' && typeof media.ytStream === 'function') {
                try {
                    if (media.ytStream(failedUrl)) {
                        log('Falling back to media.ytStream for ' + failedUrl);
                        return;
                    }
                } catch (err) {
                    debug('media.ytStream fallback failed: ' + err);
                }
            }

            if (searchJob.candidates.length > 0 && searchJob.attempt < MAX_ENQUEUE_RETRIES) {
                dispatchSearchCandidates(searchJob.mode, searchJob.candidates, searchJob.attempt + 1, searchJob.query, searchJob.reply);
            } else {
                searchJob.reply('[AutoRadio] Failed to ' + (searchJob.mode === 'play' ? 'play' : 'queue') + ' "' + searchJob.query + '": ' + (message || 'yt-dlp error'));
            }
            return;
        }

        if (!pendingJob || jobKey !== pendingJob.jobId) {
            return;
        }

        const failedJob = pendingJob;
        pendingJob = null;

        log('yt-dlp failed for ' + buildWatchUrl(failedJob.candidate.videoId) + ': ' + (message || 'unknown error'));
        failedVideoIds[failedJob.candidate.videoId] = Date.now();

        if ((radioEnabled || failedJob.reason === 'manual-next') && !manuallyStopped) {
            enqueueCandidateList(failedJob.candidates, failedJob.attempt + 1, failedJob.reason);
        }
    });

    // -------------------------------------------------------------------------
    // Chat command handling & default SinusBot command tracking
    // -------------------------------------------------------------------------
    let radioRegisteredWithCommandLib = false;

    function getCommandPrefix() {
        try {
            if (typeof engine.getCommandPrefix === 'function') {
                const prefix = engine.getCommandPrefix();
                if (prefix) return prefix;
            }
        } catch (err) {
            // fallback
        }
        return '!';
    }

    function replyToChat(ev, message) {
        try {
            if (ev && typeof ev.reply === 'function') {
                ev.reply(message);
                return;
            }
            if (ev && ev.mode === 1 && ev.client && typeof ev.client.chat === 'function') {
                ev.client.chat(message);
                return;
            }
            if (ev && ev.mode === 2 && ev.channel && typeof ev.channel.chat === 'function') {
                ev.channel.chat(message);
                return;
            }
            if (ev && ev.client && typeof ev.client.chat === 'function') {
                ev.client.chat(message);
                return;
            }
            backend.chat(message);
        } catch (err) {
            debug('Failed to reply to chat: ' + err);
        }
    }

    function orderSearchResults(results, query) {
        const valid = (results || []).filter(function (item) {
            return item && item.videoId;
        });
        if (/\b(live|livestream|radio|stream|24\/7)\b/i.test(query || '')) {
            return valid;
        }
        const nonLive = [];
        const live = [];
        for (let i = 0; i < valid.length; i++) {
            if (valid[i].isLive) {
                live.push(valid[i]);
            } else {
                nonLive.push(valid[i]);
            }
        }
        return nonLive.concat(live);
    }

    function dispatchSearchCandidates(mode, candidates, attempt, query, reply) {
        if (!candidates || candidates.length === 0) {
            reply('[AutoRadio] No playable YouTube results found for "' + query + '".');
            return;
        }

        if (attempt > MAX_ENQUEUE_RETRIES) {
            reply('[AutoRadio] Failed to ' + (mode === 'play' ? 'play' : 'queue') + ' "' + query + '" after ' + MAX_ENQUEUE_RETRIES + ' attempts.');
            return;
        }

        const candidate = candidates[0];
        const remaining = candidates.slice(1);
        const url = buildWatchUrl(candidate.videoId);
        const label = formatTrackLabel(candidate);

        manuallyStopped = false;
        delete radioQueuedMeta[candidate.videoId];
        recentUserVideoIds[candidate.videoId] = Date.now();
        userRequestedMeta[candidate.videoId] = {
            videoId: candidate.videoId,
            title: candidate.title || '',
            artist: candidate.artist || '',
            url: url
        };

        const useYtdlSave = SETTINGS.enqueueMethod === 'qytdl';
        let jobId;
        let callError = null;
        try {
            if (mode === 'play') {
                if (useYtdlSave && typeof media.ytdl === 'function') {
                    jobId = media.ytdl(url, true);
                } else {
                    jobId = media.yt(url);
                }
            } else {
                if (useYtdlSave && typeof media.enqueueYtdl === 'function') {
                    jobId = media.enqueueYtdl(url);
                } else {
                    jobId = media.enqueueYt(url);
                }
            }
        } catch (err) {
            callError = err;
        }

        if (callError || !jobId) {
            if (callError) {
                log('Search ' + mode + ' media call failed for ' + url + ': ' + callError);
            } else {
                log('Search ' + mode + ' media call returned empty jobId for ' + url);
            }
            if (mode === 'play' && typeof media.ytStream === 'function') {
                try {
                    if (media.ytStream(url)) {
                        log('Search play streaming fallback succeeded for ' + url);
                        reply('[AutoRadio] Streaming: ' + label + ' (' + url + ')');
                        return;
                    }
                } catch (streamErr) {
                    debug('media.ytStream fallback failed: ' + streamErr);
                }
            }
            dispatchSearchCandidates(mode, remaining, attempt + 1, query, reply);
            return;
        }

        const jobKey = String(jobId);
        manualSearchJobs[jobKey] = {
            jobId: jobKey,
            mode: mode,
            candidate: candidate,
            candidates: remaining,
            attempt: attempt,
            query: query,
            reply: reply,
            startedAt: Date.now()
        };

        log('Search (' + mode + ', attempt ' + attempt + '): ' + label + ' [' + url + ']');
        if (attempt === 1) {
            reply(
                mode === 'play'
                    ? '[AutoRadio] Playing: ' + label + ' (' + url + ')'
                    : '[AutoRadio] Added to queue: ' + label + ' (' + url + ')'
            );
        } else {
            reply('[AutoRadio] Retrying with: ' + label + ' (' + url + ')');
        }
    }

    function executeSearchCommand(mode, rawQuery, reply) {
        const prefix = getCommandPrefix();
        const cmdName = mode === 'play' ? SETTINGS.searchPlayCommand : SETTINGS.searchQueueCommand;
        const query = rawQuery ? String(rawQuery).trim() : '';
        debug('!' + cmdName + ' invoked: query="' + query + '"');

        if (!query) {
            reply('[AutoRadio] Usage: ' + prefix + cmdName + ' <song name or YouTube URL>');
            return;
        }

        manuallyStopped = false;
        const directId = extractYouTubeVideoId(query);
        if (directId) {
            dispatchSearchCandidates(
                mode,
                [{ videoId: directId, title: '', artist: '', durationSec: 0, isLive: false }],
                1,
                query,
                reply
            );
            return;
        }

        searchYouTube(query, function (results) {
            const ordered = orderSearchResults(results, query);
            if (ordered.length === 0) {
                reply('[AutoRadio] No YouTube results found for "' + query + '".');
                return;
            }
            dispatchSearchCandidates(mode, ordered, 1, query, reply);
        });
    }

    function executeRadioCommand(action, reply) {
        const prefix = getCommandPrefix();
        const arg1 = action ? String(action).trim().toLowerCase() : '';
        debug('!radio command invoked: action="' + (arg1 || 'status') + '"');

        if (!arg1 || arg1 === 'status') {
            const recentSeeds = selectSeedEntries().slice(0, 3).map(formatTrackLabel);
            const seedSummary = recentSeeds.length > 0 ? recentSeeds.join(' | ') : 'none yet';
            const isPlayingNow = Boolean(audio.isPlaying());
            const qLen = (media.getQueue() || []).length;
            let playbackSummary = 'Playing: no (queue: ' + qLen + ')';
            if (isPlayingNow) {
                const curTrack = media.getCurrentTrack();
                const durMs = curTrack ? Number(safeTrackCall(curTrack, 'duration') || 0) : 0;
                if (durMs > 0) {
                    const posMs = normalizeTrackPositionMs(audio.getTrackPosition(), durMs, false);
                    playbackSummary = 'Playing: yes (' + Math.round(posMs / 1000) + 's/' + Math.round(durMs / 1000) + 's, queue: ' + qLen + ')';
                } else {
                    playbackSummary = 'Playing: yes (stream/unknown dur, queue: ' + qLen + ')';
                }
            }
            reply(
                '[AutoRadio] Status: ' + (radioEnabled ? 'ON' : 'OFF')
                + ' | Mode: !' + SETTINGS.enqueueMethod
                + ' | ' + playbackSummary
                + ' | History: ' + history.length + ' song(s)'
                + ' | Lead time: ' + SETTINGS.leadTimeSeconds + 's'
                + ' | Recent seeds: ' + seedSummary
            );
            return;
        }

        if (arg1 === 'on' || arg1 === 'enable') {
            setRadioEnabled(true);
            manuallyStopped = false;
            reply('[AutoRadio] Enabled. I will automatically !' + SETTINGS.enqueueMethod + ' related songs when the queue is empty.');
            return;
        }

        if (arg1 === 'off' || arg1 === 'disable') {
            setRadioEnabled(false);
            reply('[AutoRadio] Disabled.');
            return;
        }

        if (arg1 === 'next' || arg1 === 'add') {
            manuallyStopped = false;
            reply('[AutoRadio] Searching for a recommended song based on previous tracks...');
            triggerAutoEnqueue('manual-next');
            return;
        }

        if (arg1 === 'history') {
            if (history.length === 0) {
                reply('[AutoRadio] No song history recorded yet.');
                return;
            }
            const lastItems = history.slice(-5).reverse().map(function (entry, idx) {
                return (idx + 1) + '. ' + formatTrackLabel(entry) + (entry.source === 'user' ? ' [user]' : ' [radio]');
            });
            reply('[AutoRadio] Recent songs:\n' + lastItems.join('\n'));
            return;
        }

        if (arg1 === 'clear' || arg1 === 'reset') {
            history = [];
            saveHistory();
            reply('[AutoRadio] Song history cleared.');
            return;
        }

        reply(
            '[AutoRadio] Commands: '
            + prefix + 'radio status | '
            + prefix + 'radio on | '
            + prefix + 'radio off | '
            + prefix + 'radio next | '
            + prefix + 'radio history | '
            + prefix + 'radio clear | '
            + prefix + SETTINGS.searchPlayCommand + ' <song> | '
            + prefix + SETTINGS.searchQueueCommand + ' <song>'
        );
    }

    function handleIncomingText(rawText, replyFn) {
        if (!rawText) return;
        const prefix = getCommandPrefix();
        const text = String(rawText).trim();
        if (!text.startsWith(prefix)) return;

        const trimmedAfterPrefix = text.slice(prefix.length).trim();
        const parts = trimmedAfterPrefix.split(/\s+/);
        if (parts.length === 0 || !parts[0]) return;

        const cmd = parts[0].toLowerCase();
        const arg1 = parts[1] ? parts[1].toLowerCase() : '';
        const rawRest = trimmedAfterPrefix.slice(parts[0].length).trim();

        // Track user-requested YouTube URLs from all default SinusBot yt commands
        if (
            cmd === 'qyt'
            || cmd === 'yt'
            || cmd === 'qytdl'
            || cmd === 'ytdl'
            || cmd === 'ytstream'
            || cmd === 'streamyt'
        ) {
            manuallyStopped = false;
            const rawUrl = parts.slice(1).join(' ');
            const vid = extractYouTubeVideoId(rawUrl);
            if (vid) {
                delete radioQueuedMeta[vid];
                recentUserVideoIds[vid] = Date.now();
                debug('Observed user ' + prefix + cmd + ' for videoId ' + vid);
            }
            return;
        }

        // Respect manual !stop and !!stop so the radio doesn't immediately restart music
        if (cmd === 'stop' || cmd === '!stop') {
            manuallyStopped = true;
            debug('Manual ' + prefix + cmd + ' detected; pausing auto-radio until next track starts.');
            return;
        }

        // Built-in command fallbacks when command.js is not loaded
        if (!radioRegisteredWithCommandLib) {
            if (cmd === 'radio') {
                executeRadioCommand(arg1, replyFn);
                return;
            }
            if (cmd === SETTINGS.searchPlayCommand) {
                executeSearchCommand('play', rawRest, replyFn);
                return;
            }
            if (cmd === SETTINGS.searchQueueCommand) {
                executeSearchCommand('queue', rawRest, replyFn);
            }
        }
    }

    // TeamSpeak 3 (and general chat) handler
    event.on('chat', function (ev) {
        if (!ev || !ev.text) return;
        if (ev.client && typeof ev.client.isSelf === 'function' && ev.client.isSelf()) {
            return;
        }
        handleIncomingText(ev.text, function (msg) {
            replyToChat(ev, msg);
        });
    });

    // Discord message handler (default sinusbot-commands.js uses 'message' on Discord)
    if (typeof engine.getBackend === 'function' && engine.getBackend() === 'discord') {
        event.on('message', function (msg) {
            if (!msg || typeof msg.content !== 'function') return;
            try {
                const author = typeof msg.author === 'function' ? msg.author() : null;
                if (author && typeof author.isSelf === 'function' && author.isSelf()) {
                    return;
                }
                if (typeof msg.authorID === 'function' && typeof backend.getBotClientID === 'function') {
                    const botId = String(backend.getBotClientID() || '');
                    const authorId = String(msg.authorID() || '');
                    if (botId && authorId && (botId === authorId || botId.indexOf('/' + authorId) !== -1)) {
                        return;
                    }
                }
            } catch (err) {
                // proceed safely
            }
            handleIncomingText(msg.content(), function (replyText) {
                if (typeof msg.reply === 'function') {
                    msg.reply(replyText);
                } else {
                    replyToChat(null, replyText);
                }
            });
        });
    }

    // Optional integration with SinusBot's default command.js library so !radio, !yts, and !qyts appear in !help
    event.on('load', function () {
        try {
            const command = require('command');
            if (command && typeof command.createCommand === 'function') {
                command.createCommand('radio')
                    .addArgument(function (args) {
                        return args.string.setName('action').optional();
                    })
                    .help('Control YouTube Auto Radio (status|on|off|next|history|clear)')
                    .manual('Automatically enqueues related YouTube tracks via !' + SETTINGS.enqueueMethod + ' when the current song is about to end and the queue is empty. Subcommands: status, on, off, next, history, clear.')
                    .exec(function (client, args, reply) {
                        executeRadioCommand(args && args.action ? args.action : '', reply);
                    });

                command.createCommand(SETTINGS.searchPlayCommand)
                    .addArgument(function (args) {
                        return args.rest.setName('query').optional();
                    })
                    .help('Search YouTube and play immediately (!yt equivalent)')
                    .manual('Searches YouTube for <query> (or accepts a direct YouTube URL) and plays the top result immediately via yt-dlp.')
                    .exec(function (client, args, reply) {
                        executeSearchCommand('play', args && args.query ? args.query : '', reply);
                    });

                command.createCommand(SETTINGS.searchQueueCommand)
                    .addArgument(function (args) {
                        return args.rest.setName('query').optional();
                    })
                    .help('Search YouTube and add to queue (!qyt equivalent)')
                    .manual('Searches YouTube for <query> (or accepts a direct YouTube URL) and adds the top result to the queue via yt-dlp.')
                    .exec(function (client, args, reply) {
                        executeSearchCommand('queue', args && args.query ? args.query : '', reply);
                    });

                radioRegisteredWithCommandLib = true;
                debug('Registered !radio, !' + SETTINGS.searchPlayCommand + ', and !' + SETTINGS.searchQueueCommand + ' commands with SinusBot command.js library.');
            }
        } catch (err) {
            debug('command.js not available; using built-in chat handler for !radio, !' + SETTINGS.searchPlayCommand + ', and !' + SETTINGS.searchQueueCommand + '.');
        }
    });

    // -------------------------------------------------------------------------
    // Lifecycle startup & teardown
    // -------------------------------------------------------------------------
    // Seed current track if script loaded mid-playback
    try {
        const activeTrack = media.getCurrentTrack();
        if (activeTrack && audio.isPlaying()) {
            currentTrackStartedAt = Date.now();
            currentTrackKey = String(safeTrackCall(activeTrack, 'id') || safeTrackCall(activeTrack, 'title') || 'track') + ':' + currentTrackStartedAt;
            recordHistoryEntry(resolveTrackMetadata(activeTrack));
        }
    } catch (err) {
        debug('Startup track inspection skipped: ' + err);
    }

    pollTimer = setInterval(checkPlaybackTick, POLL_INTERVAL_MS);

    event.on('unload', function () {
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        clearResumeQueueTimer();
        saveHistory();
        debug('Unloaded cleanly.');
    });

    log('Loaded v' + meta.version + ' (status: ' + (radioEnabled ? 'ON' : 'OFF') + ', mode: !' + SETTINGS.enqueueMethod + ', search: !' + SETTINGS.searchPlayCommand + '/!' + SETTINGS.searchQueueCommand + ', leadTime: ' + SETTINGS.leadTimeSeconds + 's, seeds: ' + SETTINGS.seedCount + ', history: ' + history.length + ')');
});
