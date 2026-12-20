'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCRIPT_PATH = path.resolve(__dirname, '..', 'youtube-auto-radio.js');
const SCRIPT_SOURCE = fs.readFileSync(SCRIPT_PATH, 'utf8');

/**
 * Creates a faithful mock of the SinusBot 1.0+ scripting runtime and loads youtube-auto-radio.js.
 */
function createSinusBotHarness(options = {}) {
    const config = Object.assign({}, options.config || {});
    const instanceStore = Object.assign({}, options.initialStore || {});
    const listeners = {};
    const logs = [];
    const channelChats = [];
    const serverChats = [];
    const enqueuedYtUrls = [];
    const enqueuedYtdlUrls = [];
    const playedYtUrls = [];
    const playedYtdlUrls = [];
    const streamedYtUrls = [];
    const registeredCommands = {};
    const httpRequests = [];
    let playQueueNextCalls = 0;

    let playing = Boolean(options.playing);
    let repeat = Boolean(options.repeat);
    let trackPositionMs = Number(options.trackPositionMs || 0);
    let currentTrack = options.currentTrack || null;
    let queue = Array.isArray(options.queue) ? options.queue.slice() : [];
    let activePlaylist = options.activePlaylist || null;
    let clientCount = typeof options.clientCount === 'number' ? options.clientCount : 2;
    let commandPrefix = options.commandPrefix || '!';
    const backendName = options.backendName || 'ts3';
    let nextJobCounter = 1;
    let enqueueYtBehavior = options.enqueueYtBehavior || null;
    const ytStreamResult = Boolean(options.ytStreamResult);
    let httpHandler = options.httpHandler || (() => ({ statusCode: 404, data: Buffer.from('') }));

    let nowMs = typeof options.initialNowMs === 'number' ? options.initialNowMs : Date.now();
    const intervals = [];
    let intervalIdCounter = 1;
    const timeouts = [];
    let timeoutIdCounter = 1;

    function makeTrack(fields) {
        return {
            id: () => fields.id || '',
            url: () => fields.url || '',
            sourceURL: () => fields.sourceURL || '',
            type: () => fields.type || '',
            title: () => fields.title || '',
            artist: () => fields.artist || '',
            tempTitle: () => fields.tempTitle || '',
            tempArtist: () => fields.tempArtist || '',
            filename: () => fields.filename || '',
            duration: () => Number(fields.duration || 0)
        };
    }

    const modules = {
        engine: {
            log: (msg) => logs.push(String(msg)),
            getCommandPrefix: () => commandPrefix,
            getBackend: () => backendName
        },
        event: {
            on: (name, cb) => {
                if (!listeners[name]) listeners[name] = [];
                listeners[name].push(cb);
            }
        },
        media: {
            getCurrentTrack: () => currentTrack,
            getQueue: () => queue.slice(),
            getActivePlaylist: () => activePlaylist,
            yt: (url) => {
                playedYtUrls.push(url);
                const jobId = 'job-yt-' + (nextJobCounter++);
                return jobId;
            },
            ytdl: (url, play) => {
                playedYtdlUrls.push({ url, play });
                const jobId = 'job-ytdl-' + (nextJobCounter++);
                return jobId;
            },
            ytStream: (url) => {
                streamedYtUrls.push(url);
                return ytStreamResult;
            },
            enqueueYt: (url) => {
                enqueuedYtUrls.push(url);
                if (typeof enqueueYtBehavior === 'function') {
                    return enqueueYtBehavior(url);
                }
                const jobId = 'job-' + (nextJobCounter++);
                return jobId;
            },
            enqueueYtdl: (url) => {
                enqueuedYtdlUrls.push(url);
                const jobId = 'job-dl-' + (nextJobCounter++);
                return jobId;
            },
            playQueueNext: () => {
                playQueueNextCalls++;
                return true;
            }
        },
        audio: {
            isPlaying: () => playing,
            isRepeat: () => repeat,
            getTrackPosition: () => trackPositionMs
        },
        backend: {
            getBotClientID: () => 'guild-1/bot-999',
            getCurrentChannel: () => ({
                getClientCount: () => clientCount,
                chat: (msg) => channelChats.push(String(msg))
            }),
            chat: (msg) => serverChats.push(String(msg))
        },
        store: {
            getInstance: (key) => instanceStore[key],
            setInstance: (key, val) => {
                // Simulate SinusBot JSON serialization
                instanceStore[key] = JSON.parse(JSON.stringify(val));
                return true;
            },
            unsetInstance: (key) => {
                delete instanceStore[key];
            }
        },
        http: {
            simpleRequest: (reqConfig, callback) => {
                httpRequests.push(reqConfig);
                try {
                    const res = httpHandler(reqConfig);
                    if (res && res.error) {
                        callback(res.error, null);
                        return;
                    }
                    const statusCode = res && typeof res.statusCode === 'number' ? res.statusCode : 200;
                    const bodyStr = res && typeof res.body === 'string'
                        ? res.body
                        : JSON.stringify(res && res.json !== undefined ? res.json : {});
                    callback(null, {
                        statusCode: statusCode,
                        status: String(statusCode),
                        headers: (res && res.headers) || {},
                        data: {
                            toString: () => bodyStr
                        }
                    });
                } catch (err) {
                    callback(String(err), null);
                }
            }
        }
    };

    if (options.enableCommandLib) {
        modules.command = {
            createCommand: (name) => {
                const cmdObj = {
                    name,
                    args: [],
                    helpText: '',
                    manualText: '',
                    handler: null,
                    addArgument(fn) {
                        const argBuilder = {
                            string: {
                                _name: '',
                                _optional: false,
                                setName(n) { this._name = n; return this; },
                                optional() { this._optional = true; return this; }
                            },
                            rest: {
                                _name: '',
                                _optional: false,
                                setName(n) { this._name = n; return this; },
                                optional() { this._optional = true; return this; }
                            }
                        };
                        this.args.push(fn(argBuilder));
                        return this;
                    },
                    help(txt) { this.helpText = txt; return this; },
                    manual(txt) { this.manualText = txt; return this; },
                    exec(fn) { this.handler = fn; return this; }
                };
                registeredCommands[name] = cmdObj;
                return cmdObj;
            }
        };
    }

    let registeredManifest = null;

    const MockDate = function (...args) {
        if (args.length === 0) {
            return new Date(nowMs);
        }
        return new Date(...args);
    };
    MockDate.now = () => nowMs;
    MockDate.UTC = Date.UTC;
    MockDate.parse = Date.parse;

    const sandbox = {
        registerPlugin: (manifest, mainFn) => {
            registeredManifest = manifest;
            mainFn({}, config, manifest);
        },
        require: (modName) => {
            if (!modules[modName]) {
                throw new Error('Unknown SinusBot module: ' + modName);
            }
            return modules[modName];
        },
        setInterval: (fn, ms) => {
            const id = intervalIdCounter++;
            intervals.push({ id, fn, ms, cleared: false });
            return id;
        },
        clearInterval: (id) => {
            for (const entry of intervals) {
                if (entry.id === id) entry.cleared = true;
            }
        },
        setTimeout: (fn, ms) => {
            const id = timeoutIdCounter++;
            timeouts.push({ id, fn, ms, cleared: false, ran: false });
            return id;
        },
        clearTimeout: (id) => {
            for (const entry of timeouts) {
                if (entry.id === id) entry.cleared = true;
            }
        },
        Math: Object.create(Math, {
            random: {
                value: options.randomFn || (() => 0)
            }
        }),
        Date: MockDate,
        JSON,
        RegExp,
        Error,
        Object,
        Array,
        String,
        Number,
        Boolean,
        parseInt,
        isNaN,
        encodeURIComponent
    };

    vm.runInNewContext(SCRIPT_SOURCE, sandbox, { filename: 'youtube-auto-radio.js' });

    function emit(eventName, ...args) {
        const list = listeners[eventName] || [];
        for (const cb of list) {
            cb(...args);
        }
    }

    function tick() {
        for (const entry of intervals) {
            if (!entry.cleared) {
                entry.fn();
            }
        }
    }

    function advanceTime(ms) {
        nowMs += ms;
    }

    function flushTimeouts() {
        for (const entry of timeouts) {
            if (!entry.cleared && !entry.ran) {
                entry.ran = true;
                entry.fn();
            }
        }
    }

    return {
        manifest: registeredManifest,
        logs,
        channelChats,
        serverChats,
        enqueuedYtUrls,
        enqueuedYtdlUrls,
        playedYtUrls,
        playedYtdlUrls,
        streamedYtUrls,
        registeredCommands,
        httpRequests,
        instanceStore,
        intervals,
        timeouts,
        makeTrack,
        emit,
        tick,
        advanceTime,
        flushTimeouts,
        getPlayQueueNextCalls: () => playQueueNextCalls,
        setPlaying: (val) => { playing = val; },
        setRepeat: (val) => { repeat = val; },
        setTrackPositionMs: (ms) => { trackPositionMs = ms; },
        setCurrentTrack: (t) => { currentTrack = t; },
        setQueue: (q) => { queue = q.slice(); },
        setActivePlaylist: (pl) => { activePlaylist = pl; },
        setClientCount: (n) => { clientCount = n; },
        setHttpHandler: (fn) => { httpHandler = fn; },
        setEnqueueYtBehavior: (fn) => { enqueueYtBehavior = fn; }
    };
}

function makeYtmNextResponse(items) {
    return {
        contents: {
            singleColumnMusicWatchNextResultsRenderer: {
                tabbedRenderer: {
                    watchNextTabbedResultsRenderer: {
                        tabs: [
                            {
                                tabRenderer: {
                                    content: {
                                        musicQueueRenderer: {
                                            playlistPanelRenderer: {
                                                contents: items.map((it) => ({
                                                    playlistPanelVideoRenderer: {
                                                        videoId: it.videoId,
                                                        title: { runs: [{ text: it.title }] },
                                                        shortBylineText: { runs: [{ text: it.artist || '' }] },
                                                        lengthText: { runs: [{ text: it.lengthText || '3:30' }] }
                                                    }
                                                }))
                                            }
                                        }
                                    }
                                }
                            }
                        ]
                    }
                }
            }
        }
    };
}

test('manifest declares required SinusBot metadata, http module, and backends', () => {
    const h = createSinusBotHarness();
    assert.ok(h.manifest);
    assert.equal(h.manifest.name, 'YouTube Auto Radio (!qyt)');
    assert.deepEqual(Array.from(h.manifest.requiredModules), ['http']);
    assert.deepEqual(Array.from(h.manifest.backends), ['ts3', 'discord']);
    assert.ok(Array.from(h.manifest.vars).length >= 10);
});

test('auto-enqueues related song via media.enqueueYt when track is about to end and queue is empty', () => {
    const h = createSinusBotHarness({
        config: { leadTimeSeconds: 20 },
        httpHandler: (req) => {
            if (req.url.includes('music.youtube.com/youtubei/v1/next')) {
                const body = JSON.parse(req.body);
                assert.equal(body.playlistId, 'RDAMVMdQw4w9WgXcQ');
                return {
                    statusCode: 200,
                    json: makeYtmNextResponse([
                        { videoId: 'dQw4w9WgXcQ', title: 'Seed Song', artist: 'Rick Astley', lengthText: '3:33' },
                        { videoId: 'yPYZpwSpKmA', title: 'Together Forever', artist: 'Rick Astley', lengthText: '3:25' },
                        { videoId: 'fJ9rUzIMcZQ', title: 'Bohemian Rhapsody', artist: 'Queen', lengthText: '5:55' },
                        { videoId: 'djV11Xbc914', title: 'Take On Me', artist: 'a-ha', lengthText: '3:48' }
                    ])
                };
            }
            return { statusCode: 404, body: '' };
        }
    });

    const track = h.makeTrack({
        id: 't1',
        sourceURL: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: 'Never Gonna Give You Up',
        artist: 'Rick Astley',
        duration: 213000
    });

    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.setQueue([]);
    h.emit('track', track);

    // Still 100s remaining -> should NOT enqueue yet
    h.setTrackPositionMs(113000);
    h.tick();
    assert.equal(h.enqueuedYtUrls.length, 0);

    // Now 15s remaining (<= 20s lead time) and queue is empty -> MUST enqueue
    h.setTrackPositionMs(198000);
    h.tick();
    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=yPYZpwSpKmA');

    // Simulate ytdl.success for that job
    h.emit('ytdl.success', {
        url: 'https://www.youtube.com/watch?v=yPYZpwSpKmA',
        jobId: 'job-1'
    });
    assert.ok(h.channelChats.some((msg) => msg.includes('Together Forever')));

    // Subsequent ticks for the SAME track must NOT enqueue a second song
    h.setTrackPositionMs(205000);
    h.tick();
    assert.equal(h.enqueuedYtUrls.length, 1);
});

test('does NOT auto-enqueue when there is already a song in the queue', () => {
    const h = createSinusBotHarness({
        config: { leadTimeSeconds: 20 },
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtmNextResponse([
                { videoId: 'aaaaaaaaaaa', title: 'Next Track', artist: 'Artist', lengthText: '3:20' },
                { videoId: 'bbbbbbbbbbb', title: 'Next Track 2', artist: 'Artist', lengthText: '3:20' },
                { videoId: 'ccccccccccc', title: 'Next Track 3', artist: 'Artist', lengthText: '3:20' }
            ])
        })
    });

    const track = h.makeTrack({
        id: 't1',
        sourceURL: 'https://youtu.be/dQw4w9WgXcQ',
        title: 'Current Song',
        duration: 180000
    });
    const queuedTrack = h.makeTrack({
        id: 't2',
        sourceURL: 'https://youtu.be/queued12345',
        title: 'User Queued Song',
        duration: 200000
    });

    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.setQueue([queuedTrack]);
    h.emit('track', track);

    h.setTrackPositionMs(170000); // 10s left
    h.tick();
    assert.equal(h.enqueuedYtUrls.length, 0);
});

test('multi-seed consensus prioritizes songs recommended by multiple previous tracks and avoids repeats/Shorts/long mixes', () => {
    const h = createSinusBotHarness({
        config: {
            leadTimeSeconds: 20,
            seedCount: 3,
            minDurationSeconds: 60,
            maxDurationMinutes: 10
        },
        httpHandler: (req) => {
            if (!req.url.includes('music.youtube.com/youtubei/v1/next')) {
                return { statusCode: 404, body: '' };
            }
            const body = JSON.parse(req.body);
            if (body.videoId === 'seedOne1111') {
                return {
                    statusCode: 200,
                    json: makeYtmNextResponse([
                        { videoId: 'shortClip11', title: 'Tiny Short', artist: 'X', lengthText: '0:35' }, // filtered (<60s)
                        { videoId: 'longMix1111', title: '2 Hour Study Mix', artist: 'Y', lengthText: '2:00:00' }, // filtered (>10m)
                        { videoId: 'liveStrm111', title: 'Lofi Radio', artist: 'Z', lengthText: 'LIVE' }, // filtered (live)
                        { videoId: 'onlySeed1AA', title: 'Only From Seed 1', artist: 'A', lengthText: '3:15' },
                        { videoId: 'sharedHit11', title: 'Shared Consensus Hit', artist: 'Consensus', lengthText: '3:45' }
                    ])
                };
            }
            if (body.videoId === 'seedTwo2222') {
                return {
                    statusCode: 200,
                    json: makeYtmNextResponse([
                        { videoId: 'seedOne1111', title: 'Song One', artist: 'Artist 1', lengthText: '3:00' }, // filtered (already played)
                        { videoId: 'reupload111', title: 'Song One (Official Video)', artist: 'Artist 1', lengthText: '3:05' }, // filtered (normalized title match)
                        { videoId: 'onlySeed2BB', title: 'Only From Seed 2', artist: 'B', lengthText: '3:10' },
                        { videoId: 'sharedHit11', title: 'Shared Consensus Hit', artist: 'Consensus', lengthText: '3:45' }
                    ])
                };
            }
            return { statusCode: 200, json: makeYtmNextResponse([]) };
        }
    });

    const t1 = h.makeTrack({
        id: '1',
        sourceURL: 'https://www.youtube.com/watch?v=seedOne1111',
        title: 'Song One',
        artist: 'Artist 1',
        duration: 180000
    });
    const t2 = h.makeTrack({
        id: '2',
        sourceURL: 'https://www.youtube.com/watch?v=seedTwo2222',
        title: 'Song Two',
        artist: 'Artist 2',
        duration: 180000
    });

    h.setPlaying(true);
    h.setCurrentTrack(t1);
    h.emit('track', t1);

    h.setCurrentTrack(t2);
    h.emit('track', t2);

    h.setQueue([]);
    h.setTrackPositionMs(168000); // 12s remaining
    h.tick();

    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=sharedHit11');
});

test('retries automatically with next candidate when ytdl.error fires', () => {
    const h = createSinusBotHarness({
        config: { leadTimeSeconds: 20 },
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtmNextResponse([
                { videoId: 'brokenVid11', title: 'Geo Blocked Song', artist: 'A', lengthText: '3:30' },
                { videoId: 'workingVd22', title: 'Working Song', artist: 'B', lengthText: '3:40' },
                { videoId: 'backupVid33', title: 'Backup Song', artist: 'C', lengthText: '3:50' }
            ])
        })
    });

    const track = h.makeTrack({
        id: 't1',
        sourceURL: 'https://www.youtube.com/watch?v=seedTrack11',
        title: 'Seed Track',
        duration: 200000
    });

    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);
    h.setTrackPositionMs(185000);
    h.tick();

    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=brokenVid11');

    // Simulate yt-dlp failing on the first candidate
    h.emit('ytdl.error', {
        url: 'https://www.youtube.com/watch?v=brokenVid11',
        jobId: 'job-1'
    }, 'Video unavailable in your country');

    assert.equal(h.enqueuedYtUrls.length, 2);
    assert.equal(h.enqueuedYtUrls[1], 'https://www.youtube.com/watch?v=workingVd22');
});

test('falls back to YouTube Web lockupViewModel and Watch Page HTML when YT Music returns empty', () => {
    const h = createSinusBotHarness({
        config: { leadTimeSeconds: 20 },
        httpHandler: (req) => {
            if (req.url.includes('music.youtube.com/youtubei/v1/next')) {
                return { statusCode: 200, json: {} };
            }
            if (req.url.includes('www.youtube.com/youtubei/v1/next')) {
                return { statusCode: 500, body: 'error' };
            }
            if (req.url.includes('www.youtube.com/watch?v=')) {
                const ytInitialData = {
                    contents: {
                        twoColumnWatchNextResults: {
                            secondaryResults: {
                                secondaryResults: {
                                    results: [
                                        {
                                            lockupViewModel: {
                                                contentId: 'lockupVid99',
                                                contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
                                                metadata: {
                                                    lockupMetadataViewModel: {
                                                        title: { content: 'Modern Lockup Song' },
                                                        metadata: {
                                                            contentMetadataViewModel: {
                                                                metadataRows: [
                                                                    { metadataParts: [{ text: { content: 'Modern Artist' } }] }
                                                                ]
                                                            }
                                                        }
                                                    }
                                                },
                                                contentImage: {
                                                    thumbnailViewModel: {
                                                        overlays: [
                                                            {
                                                                thumbnailBottomOverlayViewModel: {
                                                                    badges: [
                                                                        { thumbnailBadgeViewModel: { text: '4:12' } }
                                                                    ]
                                                                }
                                                            }
                                                        ]
                                                    }
                                                }
                                            }
                                        }
                                    ]
                                }
                            }
                        }
                    }
                };
                return {
                    statusCode: 200,
                    body: '<html><script>var ytInitialData = ' + JSON.stringify(ytInitialData) + ';</script></html>'
                };
            }
            return { statusCode: 404, body: '' };
        }
    });

    const track = h.makeTrack({
        id: 't1',
        sourceURL: 'https://www.youtube.com/watch?v=seedFallb11',
        title: 'Fallback Seed',
        duration: 180000
    });

    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);
    h.setTrackPositionMs(170000);
    h.tick();

    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=lockupVid99');
});

test('resolves non-YouTube local track via YouTube search and fetches related songs', () => {
    const h = createSinusBotHarness({
        config: { leadTimeSeconds: 20 },
        httpHandler: (req) => {
            if (req.url.includes('youtubei/v1/search')) {
                const body = JSON.parse(req.body);
                assert.equal(body.query, 'Daft Punk Instant Crush');
                return {
                    statusCode: 200,
                    json: {
                        contents: {
                            twoColumnSearchResultsRenderer: {
                                primaryContents: {
                                    sectionListRenderer: {
                                        contents: [{
                                            itemSectionRenderer: {
                                                contents: [{
                                                    videoRenderer: {
                                                        videoId: 'a5uQMwRMHcs',
                                                        title: { runs: [{ text: 'Daft Punk - Instant Crush' }] },
                                                        lengthText: { simpleText: '5:38' }
                                                    }
                                                }]
                                            }
                                        }]
                                    }
                                }
                            }
                        }
                    }
                };
            }
            if (req.url.includes('music.youtube.com/youtubei/v1/next')) {
                const body = JSON.parse(req.body);
                assert.equal(body.videoId, 'a5uQMwRMHcs');
                return {
                    statusCode: 200,
                    json: makeYtmNextResponse([
                        { videoId: 'sOS9aOIXPEk', title: 'Something About Us', artist: 'Daft Punk', lengthText: '3:51' },
                        { videoId: 'FGBhQbmPwH8', title: 'One More Time', artist: 'Daft Punk', lengthText: '5:21' },
                        { videoId: '4D7u5KF7SP8', title: 'Get Lucky', artist: 'Daft Punk', lengthText: '4:08' }
                    ])
                };
            }
            return { statusCode: 404, body: '' };
        }
    });

    const localTrack = h.makeTrack({
        id: 'local-1',
        url: 'track://abc-123',
        sourceURL: '',
        title: 'Instant Crush',
        artist: 'Daft Punk',
        duration: 338000
    });

    h.setPlaying(true);
    h.setCurrentTrack(localTrack);
    h.emit('track', localTrack);
    h.setTrackPositionMs(325000);
    h.tick();

    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=sOS9aOIXPEk');
});

test('trackEnd safety net enqueues and calls playQueueNext when playback stopped during download', () => {
    const h = createSinusBotHarness({
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtmNextResponse([
                { videoId: 'safetyVid11', title: 'Safety Net Track', artist: 'Band', lengthText: '3:20' },
                { videoId: 'safetyVid22', title: 'Safety Net Track 2', artist: 'Band', lengthText: '3:20' },
                { videoId: 'safetyVid33', title: 'Safety Net Track 3', artist: 'Band', lengthText: '3:20' }
            ])
        })
    });

    const track = h.makeTrack({
        id: 't-unknown-dur',
        sourceURL: 'https://www.youtube.com/watch?v=seedUnk1111',
        title: 'Unknown Duration Stream',
        duration: 0 // pre-end poll cannot know remaining time
    });

    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);

    // Track ends suddenly with empty queue
    h.setPlaying(false);
    h.setQueue([]);
    h.emit('trackEnd', track);

    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=safetyVid11');

    // Now yt-dlp finishes and places item in queue while bot is stopped
    h.setQueue([h.makeTrack({ id: 'q1', title: 'Safety Net Track', duration: 200000 })]);
    h.emit('ytdl.success', {
        url: 'https://www.youtube.com/watch?v=safetyVid11',
        jobId: 'job-1'
    });

    assert.equal(h.getPlayQueueNextCalls(), 1);
});

test('respects !stop, !radio off/on/status/history/clear/next, pauseWhenAlone, and TS3 BBCode URLs', () => {
    const replies = [];
    const client = {
        isSelf: () => false,
        chat: (msg) => replies.push(msg)
    };
    const channel = {
        chat: (msg) => replies.push(msg)
    };

    const h = createSinusBotHarness({
        config: { pauseWhenAlone: true },
        clientCount: 1, // bot is alone
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtmNextResponse([
                { videoId: 'nextRadio11', title: 'Manual Next Song', artist: 'DJ', lengthText: '3:15' },
                { videoId: 'nextRadio22', title: 'Manual Next Song 2', artist: 'DJ', lengthText: '3:15' },
                { videoId: 'nextRadio33', title: 'Manual Next Song 3', artist: 'DJ', lengthText: '3:15' }
            ])
        })
    });

    // User sends TS3 BBCode !qyt link
    h.emit('chat', {
        mode: 2,
        client,
        channel,
        text: '!qyt [URL]https://youtu.be/ts3Video111[/URL]'
    });

    const track = h.makeTrack({
        id: 't-ts3',
        sourceURL: 'https://www.youtube.com/watch?v=ts3Video111',
        title: 'TS3 Track',
        duration: 120000
    });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);
    h.setTrackPositionMs(110000);

    // Bot is alone + pauseWhenAlone=true -> should NOT auto-enqueue
    h.tick();
    assert.equal(h.enqueuedYtUrls.length, 0);

    // User runs !stop -> even if someone joins, trackEnd should NOT restart playback
    h.setClientCount(3);
    h.emit('chat', { mode: 2, client, channel, text: '!stop' });
    h.setPlaying(false);
    h.emit('trackEnd', track);
    assert.equal(h.enqueuedYtUrls.length, 0);

    // !radio status & !radio history
    h.emit('chat', { mode: 1, client, channel, text: '!radio status' });
    assert.ok(replies[replies.length - 1].includes('Status: ON'));
    assert.ok(replies[replies.length - 1].includes('History: 1 song(s)'));

    h.emit('chat', { mode: 1, client, channel, text: '!radio history' });
    assert.ok(replies[replies.length - 1].includes('TS3 Track [user]'));

    // !radio off disables, !radio next still works on demand
    h.emit('chat', { mode: 1, client, channel, text: '!radio off' });
    assert.equal(h.instanceStore.yt_auto_radio_enabled_v1, false);

    h.emit('chat', { mode: 1, client, channel, text: '!radio next' });
    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=nextRadio11');

    // !radio clear empties history
    h.emit('chat', { mode: 1, client, channel, text: '!radio clear' });
    assert.deepEqual(h.instanceStore.yt_auto_radio_history_v1, []);

    // unload clears polling timer cleanly
    h.emit('unload');
    assert.ok(h.intervals.every((i) => i.cleared));
});

test('uses fallbackQueries when history is empty on !radio next', () => {
    const replies = [];
    const client = { isSelf: () => false, chat: (msg) => replies.push(msg) };
    const channel = { chat: (msg) => replies.push(msg) };

    const h = createSinusBotHarness({
        config: {
            fallbackQueries: 'https://youtu.be/fallbkId123'
        }
    });

    h.emit('chat', { mode: 2, client, channel, text: '!radio next' });
    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=fallbkId123');
});

test('skips auto-enqueue when repeat is enabled or when skipWhenPlaylistActive is checked and a playlist is active', () => {
    const h = createSinusBotHarness({
        config: { leadTimeSeconds: 20, skipWhenPlaylistActive: true },
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtmNextResponse([
                { videoId: 'shouldNotQ1', title: 'Should Not Queue', artist: 'X', lengthText: '3:30' }
            ])
        })
    });

    const track = h.makeTrack({
        id: 't-guard',
        sourceURL: 'https://www.youtube.com/watch?v=guardSeed11',
        title: 'Guard Track',
        duration: 120000
    });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);
    h.setTrackPositionMs(112000);

    // Repeat is ON -> skip
    h.setRepeat(true);
    h.tick();
    assert.equal(h.enqueuedYtUrls.length, 0);

    // Repeat is OFF, active playlist present -> skip
    h.setRepeat(false);
    h.setActivePlaylist({ id: () => 'pl-1' });
    h.tick();
    assert.equal(h.enqueuedYtUrls.length, 0);

    // Clear playlist -> now enqueues!
    h.setActivePlaylist(null);
    h.tick();
    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=shouldNotQ1');
});

test('captures YouTube video ID from ytdl.success even when Track.sourceURL() is empty', () => {
    const h = createSinusBotHarness({
        config: { leadTimeSeconds: 20 },
        httpHandler: (req) => {
            if (req.url.includes('music.youtube.com/youtubei/v1/next')) {
                const body = JSON.parse(req.body);
                assert.equal(body.videoId, 'ytdlOnly123');
                return {
                    statusCode: 200,
                    json: makeYtmNextResponse([
                        { videoId: 'afterYtdl11', title: 'Related After YTDL', artist: 'Band', lengthText: '3:45' },
                        { videoId: 'afterYtdl22', title: 'Related After YTDL 2', artist: 'Band', lengthText: '3:45' },
                        { videoId: 'afterYtdl33', title: 'Related After YTDL 3', artist: 'Band', lengthText: '3:45' }
                    ])
                };
            }
            return { statusCode: 404, body: '' };
        }
    });

    // User ran !qyt -> ytdl.success fires first, then track starts with empty sourceURL
    h.emit('ytdl.success', {
        url: 'https://www.youtube.com/watch?v=ytdlOnly123',
        jobId: 'user-job-99'
    });

    const track = h.makeTrack({
        id: 'stream-temp',
        url: 'track://temp-stream',
        sourceURL: '',
        title: 'Streamed YT Track',
        duration: 180000
    });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);
    h.setTrackPositionMs(170000);
    h.tick();

    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=afterYtdl11');
});

test('uses media.enqueueYtdl when enqueueMethod is set to !qytdl (1)', () => {
    const h = createSinusBotHarness({
        config: { enqueueMethod: '1', leadTimeSeconds: 25 },
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtmNextResponse([
                { videoId: 'savedLib111', title: 'Saved Library Song', artist: 'Band', lengthText: '3:30' },
                { videoId: 'savedLib222', title: 'Saved Library Song 2', artist: 'Band', lengthText: '3:30' },
                { videoId: 'savedLib333', title: 'Saved Library Song 3', artist: 'Band', lengthText: '3:30' }
            ])
        })
    });

    const track = h.makeTrack({
        id: 't1',
        sourceURL: 'https://www.youtube.com/watch?v=seedSave111',
        title: 'Seed Track',
        duration: 180000
    });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);
    h.setTrackPositionMs(160000); // 20s remaining (<= 25s default lead time)
    h.tick();

    assert.equal(h.enqueuedYtUrls.length, 0);
    assert.equal(h.enqueuedYtdlUrls.length, 1);
    assert.equal(h.enqueuedYtdlUrls[0], 'https://www.youtube.com/watch?v=savedLib111');
});

test('matches multiple queued ytdl.success events in FIFO playback order when sourceURL is empty', () => {
    const h = createSinusBotHarness();

    h.emit('ytdl.success', { url: 'https://www.youtube.com/watch?v=firstQyt111', jobId: 'u1' });
    h.emit('ytdl.success', { url: 'https://www.youtube.com/watch?v=secndQyt222', jobId: 'u2' });

    const track1 = h.makeTrack({ id: 'tmp1', title: 'First Song', duration: 180000 });
    const track2 = h.makeTrack({ id: 'tmp2', title: 'Second Song', duration: 180000 });

    h.emit('track', track1);
    h.emit('track', track2);

    const saved = h.instanceStore.yt_auto_radio_history_v1;
    assert.equal(saved.length, 2);
    assert.equal(saved[0].videoId, 'firstQyt111');
    assert.equal(saved[1].videoId, 'secndQyt222');
});

test('handles Discord message events, !ytstream user seeds, and !!stop default command', () => {
    const discordReplies = [];
    const h = createSinusBotHarness({
        backendName: 'discord',
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtmNextResponse([
                { videoId: 'discNext111', title: 'Discord Radio Track', artist: 'DJ', lengthText: '3:30' }
            ])
        })
    });

    function makeDiscordMsg(text, authorId = 'user-123') {
        return {
            content: () => text,
            authorID: () => authorId,
            author: () => ({ isSelf: () => authorId === 'bot-999' }),
            reply: (msg) => discordReplies.push(msg)
        };
    }

    // Observe !ytstream on Discord
    h.emit('message', makeDiscordMsg('!ytstream https://youtu.be/discSeed111'));
    const track = h.makeTrack({
        id: 'd1',
        sourceURL: 'https://www.youtube.com/watch?v=discSeed111',
        title: 'Discord Stream Track',
        duration: 180000
    });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);

    // Default !!stop command pauses auto-radio
    h.emit('message', makeDiscordMsg('!!stop'));
    h.setPlaying(false);
    h.emit('trackEnd', track);
    assert.equal(h.enqueuedYtUrls.length, 0);

    // !radio status works on Discord via message event
    h.emit('message', makeDiscordMsg('!radio status'));
    assert.equal(discordReplies.length, 1);
    assert.ok(discordReplies[0].includes('Mode: !qyt'));
    assert.ok(discordReplies[0].includes('Lead time: 25s'));

    // Self messages from bot are ignored
    h.emit('message', makeDiscordMsg('!radio off', 'bot-999'));
    assert.equal(discordReplies.length, 1);
});

test('registers !radio with SinusBot default command.js on load without double-replying', () => {
    const h = createSinusBotHarness({ enableCommandLib: true });
    h.emit('load');

    assert.ok(h.registeredCommands.radio);
    assert.equal(h.registeredCommands.radio.args.length, 1);
    assert.equal(h.registeredCommands.radio.args[0]._optional, true);

    // Calling via command.js handler replies once
    const cmdReplies = [];
    h.registeredCommands.radio.handler({}, { action: 'status' }, (msg) => cmdReplies.push(msg));
    assert.equal(cmdReplies.length, 1);
    assert.ok(cmdReplies[0].includes('Status: ON'));

    // Direct chat event does NOT double-reply when command.js is active
    const chatReplies = [];
    h.emit('chat', {
        mode: 1,
        client: { isSelf: () => false, chat: (msg) => chatReplies.push(msg) },
        text: '!radio status'
    });
    assert.equal(chatReplies.length, 0);
});

test('auto-detects audio.getTrackPosition() returning seconds instead of milliseconds', () => {
    const h = createSinusBotHarness({
        initialNowMs: 1700000000000,
        config: { leadTimeSeconds: 25, debugLog: true },
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtmNextResponse([
                { videoId: 'secUnitNxt1', title: 'Next After Seconds Track', artist: 'Band', lengthText: '3:30' }
            ])
        })
    });

    const track = h.makeTrack({
        id: 't-sec',
        sourceURL: 'https://www.youtube.com/watch?v=secSeed1111',
        title: 'Seconds Position Track',
        duration: 170000 // 170 seconds in ms
    });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);

    // First sample: 150 (in seconds -> 20s remaining)
    h.setTrackPositionMs(150);
    h.tick();
    assert.equal(h.enqueuedYtUrls.length, 0); // first sample is < 1000ms without wall-clock delta yet

    // Advance clock 2000ms, position advances +2 -> detected as seconds (152s / 170s = 18s left <= 25s)
    h.advanceTime(2000);
    h.setTrackPositionMs(152);
    h.tick();

    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=secUnitNxt1');
    assert.ok(h.logs.some((l) => l.includes('Detected audio.getTrackPosition() unit: seconds')));
});

test('extracts YouTube video ID from TeamSpeak [URL=...]label[/URL] BBCode chat links', () => {
    const h = createSinusBotHarness({
        config: { leadTimeSeconds: 25 },
        httpHandler: (req) => {
            if (req.url.includes('music.youtube.com/youtubei/v1/next')) {
                const body = JSON.parse(req.body);
                assert.equal(body.videoId, 'ts3Labeled1');
                return {
                    statusCode: 200,
                    json: makeYtmNextResponse([
                        { videoId: 'aftrTs3Lbl1', title: 'Related Song', artist: 'Artist', lengthText: '3:30' }
                    ])
                };
            }
            return { statusCode: 404, body: '' };
        }
    });

    h.emit('chat', {
        mode: 2,
        client: { isSelf: () => false, chat: () => {} },
        channel: { chat: () => {} },
        text: '!qyt [URL=https://youtu.be/ts3Labeled1]Cool Song[/URL]'
    });

    // Simulate ytdl.success + track starting with empty sourceURL
    h.emit('ytdl.success', { url: 'https://www.youtube.com/watch?v=ts3Labeled1', jobId: 'u-bbcode' });
    const track = h.makeTrack({ id: 'bb-1', title: 'Cool Song', duration: 180000 });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);
    h.setTrackPositionMs(165000);
    h.tick();

    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=aftrTs3Lbl1');
});

test('delayed playQueueNext() fires when queue is populated shortly after ytdl.success', () => {
    const h = createSinusBotHarness({
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtmNextResponse([
                { videoId: 'delayedVid1', title: 'Delayed Queue Track', artist: 'Band', lengthText: '3:20' }
            ])
        })
    });

    const track = h.makeTrack({
        id: 't-delay',
        sourceURL: 'https://www.youtube.com/watch?v=delaySeed11',
        title: 'Delay Seed',
        duration: 0
    });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);

    // Track ends with empty queue -> triggers track-end enqueue
    h.setPlaying(false);
    h.setQueue([]);
    h.emit('trackEnd', track);
    assert.equal(h.enqueuedYtUrls.length, 1);

    // ytdl.success arrives BEFORE queue has been updated
    h.emit('ytdl.success', { url: 'https://www.youtube.com/watch?v=delayedVid1', jobId: 'job-1' });
    assert.equal(h.getPlayQueueNextCalls(), 0);

    // SinusBot populates queue right afterward; delayed timeout triggers playQueueNext()
    h.setQueue([h.makeTrack({ id: 'q-delayed', title: 'Delayed Queue Track', duration: 200000 })]);
    h.flushTimeouts();
    assert.equal(h.getPlayQueueNextCalls(), 1);
});

test('falls back to track.filename() when title() and tempTitle() are empty', () => {
    const h = createSinusBotHarness({
        config: { leadTimeSeconds: 25 },
        httpHandler: (req) => {
            if (req.url.includes('youtubei/v1/search')) {
                const body = JSON.parse(req.body);
                assert.equal(body.query, 'Linkin Park - Numb');
                return {
                    statusCode: 200,
                    json: {
                        contents: {
                            twoColumnSearchResultsRenderer: {
                                primaryContents: {
                                    sectionListRenderer: {
                                        contents: [{
                                            itemSectionRenderer: {
                                                contents: [{
                                                    videoRenderer: {
                                                        videoId: 'kXYiU_JCYtU',
                                                        title: { runs: [{ text: 'Numb (Official Music Video) - Linkin Park' }] },
                                                        lengthText: { simpleText: '3:07' }
                                                    }
                                                }]
                                            }
                                        }]
                                    }
                                }
                            }
                        }
                    }
                };
            }
            if (req.url.includes('music.youtube.com/youtubei/v1/next')) {
                return {
                    statusCode: 200,
                    json: makeYtmNextResponse([
                        { videoId: 'eVTXPUF4Oz4', title: 'In The End', artist: 'Linkin Park', lengthText: '3:36' }
                    ])
                };
            }
            return { statusCode: 404, body: '' };
        }
    });

    const track = h.makeTrack({
        id: 'file-only',
        filename: 'Linkin Park - Numb.mp3',
        duration: 187000
    });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);
    h.setTrackPositionMs(170000);
    h.tick();

    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=eVTXPUF4Oz4');
});

test('!radio status includes live playback state, position/duration, and queue length', () => {
    const replies = [];
    const client = { isSelf: () => false, chat: (msg) => replies.push(msg) };
    const channel = { chat: (msg) => replies.push(msg) };

    const h = createSinusBotHarness();
    const track = h.makeTrack({
        id: 't-stat',
        sourceURL: 'https://www.youtube.com/watch?v=statSeed111',
        title: 'Status Track',
        duration: 180000
    });
    h.setPlaying(true);
    h.setCurrentTrack(track);
    h.emit('track', track);
    h.setTrackPositionMs(120000);
    h.setQueue([]);

    h.emit('chat', { mode: 2, client, channel, text: '!radio status' });
    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes('Playing: yes (120s/180s, queue: 0)'));
});

function makeYtSearchResponse(items) {
    return {
        contents: {
            twoColumnSearchResultsRenderer: {
                primaryContents: {
                    sectionListRenderer: {
                        contents: [{
                            itemSectionRenderer: {
                                contents: items.map((it) => ({
                                    videoRenderer: {
                                        videoId: it.videoId,
                                        title: { runs: [{ text: it.title }] },
                                        ownerText: { runs: [{ text: it.artist || '' }] },
                                        lengthText: it.isLive ? { simpleText: 'LIVE' } : { simpleText: it.lengthText || '3:30' }
                                    }
                                }))
                            }
                        }]
                    }
                }
            }
        }
    };
}

test('!yts searches YouTube, plays immediately via media.yt, replies with title/URL, and tags track as [user]', () => {
    const replies = [];
    const client = { isSelf: () => false, chat: (msg) => replies.push(msg) };
    const channel = { chat: (msg) => replies.push(msg) };

    const h = createSinusBotHarness({
        httpHandler: (req) => {
            if (req.url.includes('youtubei/v1/search')) {
                const body = JSON.parse(req.body);
                assert.equal(body.query, 'linkin park numb');
                return {
                    statusCode: 200,
                    json: makeYtSearchResponse([
                        { videoId: 'kXYiU_JCYtU', title: 'Numb', artist: 'Linkin Park', lengthText: '3:08' },
                        { videoId: '8qJcbeO3Ajs', title: 'Numb (Alt)', artist: 'LatinHype', lengthText: '3:06' }
                    ])
                };
            }
            return { statusCode: 404, body: '' };
        }
    });

    h.emit('chat', { mode: 2, client, channel, text: '!yts linkin park numb' });
    assert.equal(h.playedYtUrls.length, 1);
    assert.equal(h.playedYtUrls[0], 'https://www.youtube.com/watch?v=kXYiU_JCYtU');
    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes('Playing: Linkin Park - Numb'));
    assert.ok(replies[0].includes('https://www.youtube.com/watch?v=kXYiU_JCYtU'));

    // Track starts with empty metadata -> filled from userRequestedMeta and tagged as [user]
    h.emit('track', h.makeTrack({ id: 't-yts', sourceURL: 'https://www.youtube.com/watch?v=kXYiU_JCYtU', duration: 188000 }));
    h.emit('chat', { mode: 1, client, channel, text: '!radio history' });
    assert.ok(replies[replies.length - 1].includes('Linkin Park - Numb [user]'));
});

test('!qyts searches YouTube, enqueues via media.enqueueYt, replies with title/URL, and auto-starts when idle', () => {
    const replies = [];
    const client = { isSelf: () => false, chat: (msg) => replies.push(msg) };
    const channel = { chat: (msg) => replies.push(msg) };

    const h = createSinusBotHarness({
        httpHandler: (req) => {
            if (req.url.includes('youtubei/v1/search')) {
                const body = JSON.parse(req.body);
                assert.equal(body.query, 'bohemian rhapsody');
                return {
                    statusCode: 200,
                    json: makeYtSearchResponse([
                        { videoId: 'fJ9rUzIMcZQ', title: 'Bohemian Rhapsody', artist: 'Queen Official', lengthText: '6:00' }
                    ])
                };
            }
            return { statusCode: 404, body: '' };
        }
    });

    h.setPlaying(false);
    h.setQueue([]);
    h.emit('chat', { mode: 2, client, channel, text: '!qyts bohemian rhapsody' });
    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=fJ9rUzIMcZQ');
    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes('Added to queue: Queen Official - Bohemian Rhapsody'));

    // SinusBot finishes downloading and inserts into queue right after ytdl.success
    h.emit('ytdl.success', { url: 'https://www.youtube.com/watch?v=fJ9rUzIMcZQ', jobId: 'job-1' });
    assert.equal(h.getPlayQueueNextCalls(), 0);
    h.setQueue([h.makeTrack({ id: 'q-1', title: 'Bohemian Rhapsody', duration: 360000 })]);
    h.flushTimeouts();
    assert.equal(h.getPlayQueueNextCalls(), 1);
});

test('!yts and !qyts use media.ytdl and media.enqueueYtdl when enqueueMethod is set to !qytdl (1)', () => {
    const replies = [];
    const client = { isSelf: () => false, chat: (msg) => replies.push(msg) };
    const channel = { chat: (msg) => replies.push(msg) };

    const h = createSinusBotHarness({
        config: { enqueueMethod: '1' },
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtSearchResponse([
                { videoId: 'Cr8K88UcO0s', title: 'Titi Me Pregunto', artist: 'Bad Bunny', lengthText: '4:51' }
            ])
        })
    });

    h.emit('chat', { mode: 2, client, channel, text: '!yts bad bunny titi' });
    h.emit('chat', { mode: 2, client, channel, text: '!qyts bad bunny titi' });

    assert.equal(h.playedYtdlUrls.length, 1);
    assert.equal(h.playedYtdlUrls[0].url, 'https://www.youtube.com/watch?v=Cr8K88UcO0s');
    assert.equal(h.playedYtdlUrls[0].play, true);
    assert.equal(h.enqueuedYtdlUrls.length, 1);
    assert.equal(h.enqueuedYtdlUrls[0], 'https://www.youtube.com/watch?v=Cr8K88UcO0s');
    assert.equal(h.playedYtUrls.length, 0);
    assert.equal(h.enqueuedYtUrls.length, 0);
});

test('!yts and !qyts handle direct YouTube URLs (including TS3 BBCode) without calling search API', () => {
    const replies = [];
    const client = { isSelf: () => false, chat: (msg) => replies.push(msg) };
    const channel = { chat: (msg) => replies.push(msg) };

    const h = createSinusBotHarness();
    h.emit('chat', { mode: 2, client, channel, text: '!yts [URL]https://youtu.be/directVid11[/URL]' });
    h.emit('chat', { mode: 2, client, channel, text: '!qyts [URL=https://www.youtube.com/watch?v=directVid22]Song[/URL]' });

    assert.equal(h.httpRequests.length, 0);
    assert.deepEqual(h.playedYtUrls, ['https://www.youtube.com/watch?v=directVid11']);
    assert.deepEqual(h.enqueuedYtUrls, ['https://www.youtube.com/watch?v=directVid22']);
});

test('!yts falls back to media.ytStream on ytdl.error and !qyts retries the next search result', () => {
    const replies = [];
    const client = { isSelf: () => false, chat: (msg) => replies.push(msg) };
    const channel = { chat: (msg) => replies.push(msg) };

    const h = createSinusBotHarness({
        ytStreamResult: true,
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtSearchResponse([
                { videoId: 'yPYZpwSpKmA', title: 'First Match', artist: 'Artist A', lengthText: '3:25' },
                { videoId: 'djV11Xbc914', title: 'Second Match', artist: 'Artist B', lengthText: '3:48' }
            ])
        })
    });

    // !yts fails -> falls back to ytStream
    h.emit('chat', { mode: 2, client, channel, text: '!yts synth pop' });
    assert.equal(h.playedYtUrls.length, 1);
    h.emit('ytdl.error', { jobId: 'job-yt-1', url: h.playedYtUrls[0] }, 'download failed');
    assert.deepEqual(h.streamedYtUrls, ['https://www.youtube.com/watch?v=yPYZpwSpKmA']);

    // !qyts fails -> retries next candidate
    h.emit('chat', { mode: 2, client, channel, text: '!qyts synth pop' });
    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=yPYZpwSpKmA');
    h.emit('ytdl.error', { jobId: 'job-2', url: h.enqueuedYtUrls[0] }, 'video unavailable');
    assert.equal(h.enqueuedYtUrls.length, 2);
    assert.equal(h.enqueuedYtUrls[1], 'https://www.youtube.com/watch?v=djV11Xbc914');
    assert.ok(replies.some((m) => m.includes('Retrying with: Artist B - Second Match')));
});

test('search skips live streams for normal queries but keeps live results when query asks for live', () => {
    const replies = [];
    const client = { isSelf: () => false, chat: (msg) => replies.push(msg) };
    const channel = { chat: (msg) => replies.push(msg) };

    const h = createSinusBotHarness({
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtSearchResponse([
                { videoId: 'rFZHOHl-L8A', title: 'lofi hip hop radio', artist: 'Lofi Girl', isLive: true },
                { videoId: 'sOS9aOIXPEk', title: 'Something About Us', artist: 'Daft Punk', lengthText: '3:51' }
            ])
        })
    });

    h.emit('chat', { mode: 2, client, channel, text: '!qyts chill music' });
    h.emit('chat', { mode: 2, client, channel, text: '!qyts lofi girl live' });

    assert.equal(h.enqueuedYtUrls.length, 2);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=sOS9aOIXPEk');
    assert.equal(h.enqueuedYtUrls[1], 'https://www.youtube.com/watch?v=rFZHOHl-L8A');
});

test('custom searchPlayCommand/searchQueueCommand names register with command.js and show usage when empty', () => {
    const h = createSinusBotHarness({
        enableCommandLib: true,
        config: {
            searchPlayCommand: '!PlaySong',
            searchQueueCommand: '!AddSong'
        },
        httpHandler: () => ({
            statusCode: 200,
            json: makeYtSearchResponse([
                { videoId: 'FGBhQbmPwH8', title: 'One More Time', artist: 'Daft Punk', lengthText: '5:21' }
            ])
        })
    });

    h.emit('load');
    assert.ok(h.registeredCommands.playsong);
    assert.ok(h.registeredCommands.addsong);
    assert.equal(h.registeredCommands.playsong.args[0]._optional, true);
    assert.equal(h.registeredCommands.addsong.args[0]._optional, true);

    const replies = [];
    h.registeredCommands.playsong.handler({}, { query: '' }, (msg) => replies.push(msg));
    assert.ok(replies[0].includes('Usage: !playsong <song name or YouTube URL>'));

    h.registeredCommands.addsong.handler({}, { query: 'daft punk one more time' }, (msg) => replies.push(msg));
    assert.equal(h.enqueuedYtUrls.length, 1);
    assert.equal(h.enqueuedYtUrls[0], 'https://www.youtube.com/watch?v=FGBhQbmPwH8');
    assert.ok(replies[1].includes('Added to queue: Daft Punk - One More Time'));

    // Direct chat event does not double-reply when command.js is active
    const chatReplies = [];
    h.emit('chat', {
        mode: 1,
        client: { isSelf: () => false, chat: (msg) => chatReplies.push(msg) },
        text: '!playsong daft punk'
    });
    assert.equal(chatReplies.length, 0);
});

