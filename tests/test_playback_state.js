/**
 * test_playback_state.js — The playback transport state machine
 * (docs/spec-play-playback-comprehensive.md; static/tts.js + state.js).
 *
 * Run with plain Node (Node 20+, no npm packages, no network):
 *
 *     node tests/test_playback_state.js
 *
 * Covers the spec's §2-E5 state model and its binding interaction rules:
 *
 * 1. ONE active transport (phase/mode/messageId/items/index/session);
 *    every start or cancel bumps `session`, and a new message takes over
 *    atomically (fresh items, fresh index).
 * 2. R2 pause = AudioContext.suspend(): the frozen clock is what freezes
 *    playback — the queue chain's await holds because onended cannot fire
 *    on a suspended context, so the SAME item resumes at the SAME offset.
 *    The fake audio context models exactly that (ends are deferred while
 *    suspended and flushed on resume).
 * 3. R2 bindings: Stop clears the paused state (sources were stopped
 *    BEFORE the freeze lifted — never "resume then stops"); a new user
 *    prompt and a replay click also clear it; pause is independent of
 *    the stop mute (pausePlayback never sets audioPlaybackStopped).
 * 4. R1 illuminator: exactly one button lit per current item; changing
 *    the item clears the previous light; the ownership token makes a
 *    late-ending playback unable to darken a newer one; a button injected
 *    AFTER its sentence started playing is lit at injection time only if
 *    that sentence is the current one.
 * 5. Completion: the live transport retires only when its message has
 *    drained AND nothing more can arrive (queues empty, not the streaming
 *    message, no in-flight fetch of its own).
 * 6. Selection precedence (docs/BUG-refresh-sequence-restart.md): a replay
 *    click with either R5/R6 setting ON starts the bubble's sequence AT the
 *    clicked item — in every settings combination (the old R5-alone
 *    start-at-0 silently ignored the selection); OFF/OFF stays single-item.
 */

"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const STATIC_DIR = path.join(__dirname, "..", "static");
const APP_SCRIPTS = ["state.js", "utils.js", "tts.js"];

/* ==========================================================================
    Fakes
    ========================================================================== */

/**
 * Minimal element stub: classList (Set-backed), dataset, children, and the
 * attribute/title fields updateTransportButtonUI() writes. Every element
 * the harness creates is registered so querySelectorAll(".a, .b") can
 * emulate the real document's class-union lookup.
 */
function makeFakeElement(id, registry) {
    const classSet = new Set();
    const el = {
        id,
        children: [],
        dataset: {},
        title: "",
        innerHTML: "",
        disabled: false,
        isConnected: true,
        _listeners: {},
        classList: {
            add: (c) => classSet.add(c),
            remove: (c) => classSet.delete(c),
            contains: (c) => classSet.has(c),
            toggle(c, force) {
                const want = force === undefined ? !classSet.has(c) : !!force;
                if (want) classSet.add(c);
                else classSet.delete(c);
                return want;
            },
        },
        get className() {
            return [...classSet].join(" ");
        },
        set className(v) {
            classSet.clear();
            String(v).split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
        },
        setAttribute(name, value) {
            el[name] = value;
        },
        addEventListener(type, fn) {
            (el._listeners[type] = el._listeners[type] || []).push(fn);
        },
        // Run the listeners registered for this event type (the sandbox
        // has no real Event/DOM; dispatchEvent is the harness's stand-in).
        dispatchEvent(evt) {
            for (const fn of (el._listeners[evt.type] || [])) fn(evt);
            return true;
        },
        appendChild(child) {
            el.children.push(child);
            child.parent = el;
            return child;
        },
        // Descendant class scan, like the real DOM's querySelectorAll —
        // startSequenceFromClick() walks a row's .audio-play-btn buttons.
        querySelectorAll(sel) {
            const classes = sel.split(",").map((s) => s.trim().replace(/^\./, ""));
            const out = [];
            const find = (node) => {
                for (const child of node.children) {
                    if (child.classList && classes.some((c) => child.classList.contains(c))) {
                        out.push(child);
                    }
                    find(child);
                }
            };
            find(el);
            return out;
        },
    };
    if (registry) registry.push(el);
    return el;
}

/**
 * Fake Web Audio with the ONE property the transport depends on: a
 * SUSPENDED context freezes the clock — onended cannot fire (the queue
 * chain's await holds) and stops register but only take effect on resume.
 * This is what makes "same item, same offset" true by construction.
 */
function makeFakeAudioContext() {
    const ctx = {
        destination: {},
        state: "running",
        sourceDelayMs: 20,
        sources: [],
        _pendingEnds: [],
        decodeAudioData: async (buffer) => ({ fake: true }),
        suspend() {
            ctx.state = "suspended";
        },
        resume() {
            ctx.state = "running";
            const pending = ctx._pendingEnds.splice(0);
            for (const fire of pending) fire();
        },
        createBufferSource() {
            const source = {
                buffer: null,
                started: false,
                ended: false,
                stopped: false,
                onended: null,
                _endTimer: null,
                connect() {},
                start() {
                    this.started = true;
                    const finish = () => {
                        if (ctx.state === "suspended") {
                            // Frozen clock: the end is deferred until resume.
                            ctx._pendingEnds.push(finish);
                            return;
                        }
                        if (source.ended) return;
                        source.ended = true;
                        if (source.onended) source.onended();
                    };
                    this._endTimer = setTimeout(finish, ctx.sourceDelayMs);
                },
                stop() {
                    if (!this.started) {
                        throw new Error("InvalidStateError: stop() before start()");
                    }
                    if (this._endTimer !== null) {
                        clearTimeout(this._endTimer);
                        this._endTimer = null;
                    }
                    if (this.ended) return;
                    this.stopped = true;
                    const finish = () => {
                        if (ctx.state === "suspended") {
                            ctx._pendingEnds.push(finish);
                            return;
                        }
                        if (source.ended) return;
                        source.ended = true;
                        if (source.onended) source.onended();
                    };
                    setTimeout(finish, 0);
                },
            };
            ctx.sources.push(source);
            return source;
        },
    };
    return ctx;
}

/**
 * Sandbox for one test: fresh elements, the fake audio context, and
 * no-op stubs for the chat.js functions tts.js calls at playback time
 * (chat.js itself is not loaded — the transport code under test never
 * reaches into the DOM beyond the illuminator classes).
 */
function createHarness() {
    const registry = [];
    const elements = new Map();
    const elementById = (id) => {
        if (!elements.has(id)) elements.set(id, makeFakeElement(id, registry));
        return elements.get(id);
    };

    const documentStub = {
        getElementById: elementById,
        createElement: (tag) => makeFakeElement(`created-${tag}`, registry),
        querySelector: () => null,
        // Class-union lookup, like the real document: ".a, .b" matches
        // every registered element carrying either class.
        querySelectorAll: (sel) => {
            const classes = sel.split(",").map((s) => s.trim().replace(/^\./, ""));
            return registry.filter((el) => classes.some((c) => el.classList.contains(c)));
        },
    };

    const audioCtx = makeFakeAudioContext();

    const speakingCalls = [];
    const persistedCalls = [];
    const sandbox = {
        console,
        document: documentStub,
        // The sequence loop fetches persisted audio files (getAudioUrl
        // paths) and decodes them; the settings-gating test watches
        // whether requestAudioPlayback() fell back to single-item replay.
        fetch: async () => ({
            ok: true,
            status: 200,
            arrayBuffer: async () => new ArrayBuffer(8),
            json: async () => ({}),
        }),
        atob: (s) => Buffer.from(s, "base64").toString("latin1"),
        requestAnimationFrame: () => 0,
        setTimeout,
        clearTimeout,
        crypto,
        TextDecoder,
        TextEncoder,
        // A vm context does not inherit host globals beyond the basics;
        // the app's fetch-abort path uses AbortController.
        AbortController,
        // Minimal Event stand-in for dispatchEvent (the sandbox has no
        // real DOM; chat.js click wiring is exercised via this).
        Event: class Event {
            constructor(type) { this.type = type; }
        },
        window: {
            AudioContext: function FakeAudioContext() {
                return audioCtx;
            },
        },
        // persistence.js helpers (not loaded here).
        uploadAudio: async () => ({ filename: "stub.wav" }),
        getAudioUrl: (room, filename) => `/api/persist/audio/${room}/${filename}`,
        // chat.js functions tts.js calls during playback (not loaded).
        beginSpeaking: (id) => speakingCalls.push(["begin", id]),
        endSpeaking: (id) => speakingCalls.push(["end", id]),
        addAudioButtonToAssistantMessage: () => null,
        playPersistedAudio: (...args) => persistedCalls.push(args),
    };

    vm.createContext(sandbox);
    for (const file of APP_SCRIPTS) {
        vm.runInContext(fs.readFileSync(path.join(STATIC_DIR, file), "utf8"), sandbox, {
            filename: file,
        });
    }
    vm.runInContext("stopAudioBtn.disabled = true", sandbox);
    // The transport code paths under test use the audio context directly.
    sandbox.__audioCtx = audioCtx;

    return {
        sandbox,
        elementById,
        audioCtx,
        speakingCalls,
        persistedCalls,
        /** Evaluate an expression inside the app context. */
        get(expression) {
            return vm.runInContext(`(() => (${expression}))()`, sandbox);
        },
        /** Run a statement inside the app context. */
        run(statement) {
            return vm.runInContext(statement, sandbox);
        },
    };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll until fn() is truthy (fake-audio timers make exact awaits racy). */
async function waitUntil(fn, timeoutMs = 2000, stepMs = 5) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (fn()) return;
        if (Date.now() > deadline) throw new Error("waitUntil timed out");
        await sleep(stepMs);
    }
}

/* ==========================================================================
    State model (spec §2-E5)
    ========================================================================== */

test("idle transport defaults", () => {
    const h = createHarness();
    assert.equal(h.get("playbackState.phase"), "idle");
    assert.equal(h.get("playbackState.mode"), null);
    assert.equal(h.get("playbackState.messageId"), null);
    assert.equal(h.get("playbackState.items.length"), 0);
    assert.equal(h.get("playbackState.index"), -1);
    assert.equal(h.get("playbackState.session"), 0);
});

test("noteLivePlaybackStart establishes the live transport and lights the sentence button", () => {
    const h = createHarness();
    // Three sentence buttons registered in fetch order (the real flow:
    // fetchTTS injects one per fetched sentence).
    h.run(`
        const b0 = document.createElement("button");
        const b1 = document.createElement("button");
        const b2 = document.createElement("button");
        noteLiveAudioButton("m1", b0);
        noteLiveAudioButton("m1", b1);
        noteLiveAudioButton("m1", b2);
    `);
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } })`);

    assert.equal(h.get("playbackState.mode"), "live");
    assert.equal(h.get("playbackState.phase"), "playing");
    assert.equal(h.get("playbackState.messageId"), "m1");
    assert.equal(h.get("playbackState.items.length"), 1);
    assert.equal(h.get("playbackState.index"), 0);
    // R1: exactly the current sentence's button is lit.
    assert.equal(
        h.get(`[...document.querySelectorAll(".audio-item-active")].length`),
        1
    );
    assert.equal(h.get(`document.querySelectorAll(".audio-item-active")[0] === liveButtons.get("m1")[0]`), true);
});

test("the next sentence continues the same transport (no session bump)", () => {
    const h = createHarness();
    h.run(`noteLiveAudioButton("m1", document.createElement("button"));
           noteLiveAudioButton("m1", document.createElement("button"));`);
    const sessionBefore = h.get("playbackState.session");
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } })`);
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s1" } })`);

    assert.equal(h.get("playbackState.session"), sessionBefore + 1); // one start = one transport
    assert.equal(h.get("playbackState.items.length"), 2);
    assert.equal(h.get("playbackState.index"), 1);
    // The previous light went dark when the item changed (R1).
    assert.equal(h.get(`liveButtons.get("m1")[0].classList.contains("audio-item-active")`), false);
    assert.equal(h.get(`liveButtons.get("m1")[1].classList.contains("audio-item-active")`), true);
});

test("re-playing an already-started buffer is identity, not a new item (skip-back restart)", () => {
    const h = createHarness();
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
           noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s1" } });`);
    // Restart sentence 0 while sentence 1 is current: same buffer object,
    // same item, index steps back — no duplicate append.
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: playbackState.items[0].buffer })`);

    assert.equal(h.get("playbackState.items.length"), 2);
    assert.equal(h.get("playbackState.index"), 0);
});

test("a different message takes over the transport atomically", () => {
    const h = createHarness();
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
           noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s1" } });`);
    const sessionBefore = h.get("playbackState.session");
    h.run(`noteLivePlaybackStart({ messageId: "m2", buffer: { id: "t0" } })`);

    assert.equal(h.get("playbackState.session"), sessionBefore + 1);
    assert.equal(h.get("playbackState.messageId"), "m2");
    assert.equal(h.get("playbackState.items.length"), 1);
    assert.equal(h.get("playbackState.index"), 0);
});

/* ==========================================================================
    R2 pause / resume — the frozen clock IS the mechanism
    ========================================================================== */

test("pause suspends the context, marks the lit button, resume lifts both", () => {
    const h = createHarness();
    h.run("audioCtx = __audioCtx");
    h.run(`noteLiveAudioButton("m1", document.createElement("button"));
           noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } })`);

    h.run("pausePlayback()");
    assert.equal(h.get("playbackState.phase"), "paused");
    assert.equal(h.audioCtx.state, "suspended");
    assert.equal(h.get(`liveButtons.get("m1")[0].classList.contains("audio-item-paused")`), true);

    h.run("resumePlayback()");
    assert.equal(h.get("playbackState.phase"), "playing");
    assert.equal(h.audioCtx.state, "running");
    assert.equal(h.get(`liveButtons.get("m1")[0].classList.contains("audio-item-paused")`), false);
});

test("pause is a no-op when idle; resume is a no-op when not paused", () => {
    const h = createHarness();
    h.run("audioCtx = __audioCtx");
    h.run("pausePlayback()");
    assert.equal(h.get("playbackState.phase"), "idle");
    assert.equal(h.audioCtx.state, "running"); // idle context never frozen
    h.run("resumePlayback()");
    assert.equal(h.get("playbackState.phase"), "idle");
});

test("pause never touches the stop mute (R2: the flags are independent)", () => {
    const h = createHarness();
    h.run("audioCtx = __audioCtx");
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
           pausePlayback()`);
    assert.equal(h.get("audioPlaybackStopped"), false);
    h.run("stopAudioPlayback()");
    // Stop lifted the pause: phase idle, context running again.
    assert.equal(h.get("playbackState.phase"), "idle");
    assert.equal(h.audioCtx.state, "running");
});

test("the queue chain waits while paused and advances on resume (same item, same offset)", async () => {
    const h = createHarness();
    h.run("audioCtx = __audioCtx");
    // Long source delay: the pause lands unmistakably MID-item.
    h.audioCtx.sourceDelayMs = 500;
    h.run(`
        audioBufferQueue.push({ messageId: "m1", buffer: { id: "s0" } });
        audioBufferQueue.push({ messageId: "m1", buffer: { id: "s1" } });
        processAudioBufferQueue();
    `);
    // Sentence 0 starts playing...
    await waitUntil(() => h.audioCtx.sources.length === 1);
    // ...and is paused mid-item.
    h.run("pausePlayback()");
    await sleep(80); // well past the source delay + inter-sentence gap
    // The frozen clock holds the chain: no second source, index unchanged.
    assert.equal(h.audioCtx.sources.length, 1);
    assert.equal(h.get("playbackState.index"), 0);
    assert.equal(h.get("playbackState.phase"), "paused");
    // Resume: sentence 0's deferred end lands, sentence 1 starts.
    h.run("resumePlayback()");
    await waitUntil(() => h.audioCtx.sources.length === 2);
    assert.equal(h.get("playbackState.index"), 1);
});

test("Stop clears the paused state and resumes the context (R2 binding)", () => {
    const h = createHarness();
    h.run("audioCtx = __audioCtx");
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
           pausePlayback()`);
    assert.equal(h.audioCtx.state, "suspended");

    h.run("stopAudioPlayback()");
    assert.equal(h.get("playbackState.phase"), "idle");
    assert.equal(h.get("playbackState.mode"), null);
    assert.equal(h.get("playbackState.items.length"), 0);
    // Sources were stopped BEFORE the freeze lifted — a resumed, stopped
    // set plays nothing ("resume then stops" never happens).
    assert.equal(h.audioCtx.state, "running");
    assert.equal(h.get("audioPlaybackStopped"), true); // the mute itself is vanilla stop
});

test("clearPlaybackTransport on an idle transport never touches the context", () => {
    const h = createHarness();
    h.run("audioCtx = __audioCtx");
    h.run("audioCtx.state = 'suspended'"); // some OTHER freeze must survive
    h.run("clearPlaybackTransport()");
    assert.equal(h.audioCtx.state, "suspended");
    assert.equal(h.get("playbackState.phase"), "idle");
});

/* ==========================================================================
    R1 illuminator — ownership tokens and late injection
    ========================================================================== */

test("clearIlluminatorFor only clears while its token is current", () => {
    const h = createHarness();
    h.run(`
        globalThis.btnA = document.createElement("button");
        globalThis.btnB = document.createElement("button");
        globalThis.tokA = setIlluminator(btnA);
        globalThis.tokB = setIlluminator(btnB);
    `);
    // Lighting B cleared A's light (the item changed).
    assert.equal(h.get("btnA.classList.contains('audio-item-active')"), false);
    assert.equal(h.get("btnB.classList.contains('audio-item-active')"), true);
    // A's token is stale: clearing with it must NOT darken B.
    h.run("clearIlluminatorFor(tokA)");
    assert.equal(h.get("btnB.classList.contains('audio-item-active')"), true);
    // B's token is current: it clears.
    h.run("clearIlluminatorFor(tokB)");
    assert.equal(h.get("btnB.classList.contains('audio-item-active')"), false);
});

test("a button injected after its sentence started is lit only if that sentence is current", () => {
    const h = createHarness();
    // Sentence 0 registered and playing.
    h.run(`noteLiveAudioButton("m1", document.createElement("button"));
           noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
           noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s1" } });`);
    // The pipeline's injection for sentence 1 lands LATE: sentence 1 IS
    // the current item, so the button lights at injection time.
    h.run(`globalThis.late = document.createElement("button");
           noteLiveAudioButton("m1", late);`);
    assert.equal(h.get("late.classList.contains('audio-item-active')"), true);
    // A button for a sentence that has NOT started stays dark.
    h.run(`globalThis.future = document.createElement("button");
           noteLiveAudioButton("m1", future);`);
    assert.equal(h.get("future.classList.contains('audio-item-active')"), false);
    // An unknown (null) message ID identifies nobody: no registration.
    h.run("noteLiveAudioButton(null, document.createElement('button'))");
    assert.equal(h.get("liveButtons.get(null) === undefined || liveButtons.get(null).length === 0"), true);
});

/* ==========================================================================
    Completion — the transport retires only when it is truly over
    ========================================================================== */

test("maybeCompleteLiveTransport retires a drained live transport", () => {
    const h = createHarness();
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } })`);
    h.run("maybeCompleteLiveTransport()");
    assert.equal(h.get("playbackState.phase"), "idle");
    assert.equal(h.get("playbackState.mode"), null);
});

test("pending work keeps the live transport alive", () => {
    const h = createHarness();
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } })`);
    // Sentences still queued to fetch...
    h.run(`ttsRequestQueue.push({ personaName: "Al", text: "more", messageId: "m1" })`);
    h.run("maybeCompleteLiveTransport()");
    assert.equal(h.get("playbackState.phase"), "playing");
    // ...or a fetch of THIS message in flight...
    h.run(`ttsRequestQueue.length = 0;
           const ctrl = new AbortController();
           ttsFetchAborts.set(ctrl, "m1");
           maybeCompleteLiveTransport();
           ttsFetchAborts.delete(ctrl);`);
    assert.equal(h.get("playbackState.phase"), "playing");
    // ...or the reply still streaming.
    h.run(`isStreaming = true; currentAssistantMessageId = "m1";
           maybeCompleteLiveTransport();`);
    assert.equal(h.get("playbackState.phase"), "playing");
    // Another reply streaming says nothing about m1.
    h.run(`currentAssistantMessageId = "m2";
           maybeCompleteLiveTransport();`);
    assert.equal(h.get("playbackState.phase"), "idle");
});

test("an idle transport is never 'completed' (no phantom clears)", () => {
    const h = createHarness();
    const session = h.get("playbackState.session");
    h.run("maybeCompleteLiveTransport()");
    assert.equal(h.get("playbackState.session"), session);
    assert.equal(h.get("playbackState.phase"), "idle");
});

/* ==========================================================================
    Context switches (R6 scope discipline)
    ========================================================================== */

test("resetPlaybackTransport clears state AND the live-button ledger", () => {
    const h = createHarness();
    h.run("audioCtx = __audioCtx");
    h.run(`noteLiveAudioButton("m1", document.createElement("button"));
           noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
           resetPlaybackTransport();`);
    assert.equal(h.get("playbackState.phase"), "idle");
    assert.equal(h.get("liveButtons.size"), 0);
    assert.equal(h.get(`document.querySelectorAll(".audio-item-active").length`), 0);
});

test("cancelActiveTransport stops the source and drops the cancelled message's queue work", () => {
    const h = createHarness();
    h.run("audioCtx = __audioCtx");
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } })`);
    // Queue work belonging to the cancelled message, and to another one.
    h.run(`
        audioBufferQueue.push({ messageId: "m1", buffer: { id: "s1" } });
        audioBufferQueue.push({ messageId: "m2", buffer: { id: "t0" } });
        globalThis.ctrl = new AbortController();
        ttsFetchAborts.set(ctrl, "m1");
        cancelActiveTransport();
    `);
    assert.equal(h.get("playbackState.phase"), "idle");
    assert.equal(h.get("audioBufferQueue.length"), 1);
    assert.equal(h.get("audioBufferQueue[0].messageId"), "m2");
    // The in-flight fetch is aborted — exactly the house pattern of
    // cancelTtsGenerationForCurrentReply: the map entry itself is removed
    // by the fetch's own (now-rejected) finally, asynchronously.
    assert.equal(h.get("ctrl.signal.aborted"), true);
});
test("new chat resets the transport without touching queues or sources", () => {
    const h = createHarness();
    h.run(`
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
        audioBufferQueue.push({ messageId: "m1", buffer: { id: "q" } });
    `);
    h.run("resetPlaybackTransport()");
    assert.equal(h.get("playbackState.phase"), "idle");
    assert.equal(h.get("liveButtons.size"), 0);
    assert.equal(h.get("audioBufferQueue.length"), 1); // untouched
});

// --- R3/R4 sequence navigation (chunk 3) ----------------------------------

test("R3 skip-back: first press restarts, later presses step, head clamps with restart", () => {
    const h = createHarness();
    h.run(`
        noteLiveAudioButton("m1", document.createElement("button"));
        noteLiveAudioButton("m1", document.createElement("button"));
        noteLiveAudioButton("m1", document.createElement("button"));
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s1" } });
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s2" } });
        // Simulate the queue chain awaiting the current item: liveNavTo's
        // processAudioBufferQueue() then only records the unshifted target.
        isPlayingAudioBuffer = true;
    `);
    assert.equal(h.get("playbackState.index"), 2);
    h.run("skipBack()"); // press 1: restart the current item (s2)
    assert.equal(h.get("playbackState.index"), 2);
    assert.equal(h.get("skipBackPresses"), 1);
    assert.equal(h.get("audioBufferQueue[0].buffer.id"), "s2");
    h.run("skipBack()"); // press 2: step back to s1
    assert.equal(h.get("playbackState.index"), 1);
    assert.equal(h.get("audioBufferQueue[0].buffer.id"), "s1");
    h.run("skipBack()"); // press 3: step back to s0
    assert.equal(h.get("playbackState.index"), 0);
    assert.equal(h.get("audioBufferQueue[0].buffer.id"), "s0");
    h.run("skipBack()"); // press 4: at the head — restart the head item (idempotent, no wrap)
    assert.equal(h.get("playbackState.index"), 0);
    assert.equal(h.get("audioBufferQueue[0].buffer.id"), "s0");
    assert.equal(h.get("audioBufferQueue.length"), 4);
});

test("the skip-back press counter resets when a NEW sentence starts naturally", () => {
    const h = createHarness();
    h.run(`
        isPlayingAudioBuffer = true;
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s1" } });
        skipBack(); // press 1: restart s1
        skipBack(); // press 2: step to s0
    `);
    assert.equal(h.get("skipBackPresses"), 2);
    // A new sentence starts by natural progression: the counter resets,
    // so the next ⏮ is a "first press" (restart) again.
    h.run(`noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s2" } })`);
    assert.equal(h.get("skipBackPresses"), 0);
    h.run("skipBack()");
    assert.equal(h.get("playbackState.index"), 2); // restarted s2, NOT stepped to s1
    assert.equal(h.get("skipBackPresses"), 1);
});

test("R4 skip-forward steps and clamps at the tail as a no-op", () => {
    const h = createHarness();
    h.run(`
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s1" } });
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s2" } });
        isPlayingAudioBuffer = true;
        skipBack(); skipBack(); skipBack(); // → step down to s0
    `);
    assert.equal(h.get("playbackState.index"), 0);
    h.run("skipForward()");
    assert.equal(h.get("playbackState.index"), 1);
    h.run("skipForward()");
    assert.equal(h.get("playbackState.index"), 2);
    // Tail: idempotent no-op — no restart of the current item, no queue entry.
    const lenBefore = h.get("audioBufferQueue.length");
    h.run("skipForward()");
    assert.equal(h.get("playbackState.index"), 2);
    assert.equal(h.get("audioBufferQueue.length"), lenBefore);
});

test("navigation while paused moves the position and STAYS paused (R2 binding)", () => {
    const h = createHarness();
    h.run(`
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s0" } });
        noteLivePlaybackStart({ messageId: "m1", buffer: { id: "s1" } });
        pausePlayback();
        skipBack(); skipBack(); // press 1 restarts s1, press 2 steps to s0
    `);
    assert.equal(h.get("playbackState.index"), 0);
    h.run("skipForward()");
    assert.equal(h.get("playbackState.phase"), "paused"); // stays paused
    assert.equal(h.get("playbackState.index"), 1); // position moved
    assert.equal(h.get("audioBufferQueue[0].buffer.id"), "s1"); // target queued for resume
    assert.equal(h.get("audioCtx ? audioCtx.sources.length : 0"), 0); // nothing started: chain frozen
});

test("sequence navigation drops a request the loop consumes at its next head", () => {
    const h = createHarness();
    h.run(`
        globalThis.b0 = document.createElement("button");
        globalThis.b0.className = "audio-play-btn";
        globalThis.b1 = document.createElement("button");
        globalThis.b1.className = "audio-play-btn";
        playbackState.mode = "sequence";
        playbackState.messageId = "m1";
        playbackState.items = [
            { btnEl: b0, filename: "a0.wav", roomName: "default" },
            { btnEl: b1, filename: "a1.wav", roomName: "default" },
        ];
        playbackState.index = 0;
        playbackState.phase = "playing";
        isPlayingAudioBuffer = true; // the loop's await is "busy"
        skipForward();
    `);
    assert.equal(h.get("sequenceNavRequest.index"), 1);
    assert.equal(h.get("playbackState.index"), 1); // bookkeeping moves immediately
    assert.ok(h.get("b1.classList.contains('audio-item-active')")); // light follows
});

// --- Bubble sequences from replay clicks (R5/R6, chunk 3) ------------------

function buildSequenceRow(h, count) {
    h.run(`
        globalThis.row = document.createElement("div");
        row.dataset.messageId = "m1";
        const container = document.createElement("div");
        container.className = "message-audio";
        row.appendChild(container);
        globalThis.btns = [];
        for (let i = 0; i < ${count}; i++) {
            const b = document.createElement("button");
            b.className = "audio-play-btn";
            b.dataset.audioFile = "a" + i + ".wav";
            container.appendChild(b);
            btns.push(b);
        }
    `);
}

test("requestAudioPlayback: settings OFF keeps the old single-item replay", () => {
    const h = createHarness();
    buildSequenceRow(h, 3);
    h.run(`requestAudioPlayback(btns[1], "default", "a1.wav", row)`);
    assert.equal(h.persistedCalls.length, 1);
    assert.equal(h.persistedCalls[0][0], "default");
    assert.equal(h.persistedCalls[0][1], "a1.wav");
    assert.equal(h.get("playbackState.phase"), "idle"); // no sequence transport
});

test("requestAudioPlayback: either setting ON starts a bubble sequence", () => {
    const h = createHarness();
    h.audioCtx.sourceDelayMs = 500; // keep the sequence mid-play for the assertion
    buildSequenceRow(h, 3);
    h.run(`
        playbackResumeFromSelection = true;
        requestAudioPlayback(btns[1], "default", "a1.wav", row);
    `);
    assert.equal(h.persistedCalls.length, 0);
    assert.equal(h.get("playbackState.mode"), "sequence");
    assert.equal(h.get("playbackState.index"), 1); // starts at the CLICKED item
    assert.equal(h.get("playbackState.items.length"), 3);
    assert.equal(h.get("playbackState.phase"), "playing");
    h.run("cancelActiveTransport()"); // cleanup: no floating source
});

test("restart-full-sequence alone starts the sequence at the CLICKED item (selection never ignored)", () => {
    const h = createHarness();
    h.audioCtx.sourceDelayMs = 500; // keep the sequence mid-play for the assertion
    buildSequenceRow(h, 3);
    h.run(`
        playbackRestartFullSequence = true;
        requestAudioPlayback(btns[1], "default", "a1.wav", row);
    `);
    assert.equal(h.persistedCalls.length, 0);
    assert.equal(h.get("playbackState.mode"), "sequence");
    // The click landed on item 1 and the sequence starts THERE (bug fix
    // docs/BUG-refresh-sequence-restart.md: the old R5-alone start-at-0
    // silently ignored the selection; the Captain's binding R5 wording
    // and PlaybackConfig's docstring both say "from the selection point").
    assert.equal(h.get("playbackState.index"), 1);
    assert.equal(h.get("playbackState.items.length"), 3);
    assert.equal(h.get("playbackState.phase"), "playing");
    h.run("cancelActiveTransport()"); // cleanup: no floating source
});

test("merged R5/R6 precedence: both ON -> the selection wins (clicked item)", () => {
    const h = createHarness();
    h.audioCtx.sourceDelayMs = 500; // keep the sequence mid-play for the assertion
    buildSequenceRow(h, 3);
    h.run(`
        playbackRestartFullSequence = true;
        playbackResumeFromSelection = true;
        requestAudioPlayback(btns[2], "default", "a2.wav", row);
    `);
    assert.equal(h.get("playbackState.mode"), "sequence");
    // The clicked item is the more specific statement of user intent (R6),
    // so it beats R5's full-sequence restart when both settings are ON.
    assert.equal(h.get("playbackState.index"), 2);
    h.run("cancelActiveTransport()"); // cleanup: no floating source
});

test("a sequence click plays from the clicked item through the tail, then retires", async () => {
    const h = createHarness();
    h.audioCtx.sourceDelayMs = 20;
    buildSequenceRow(h, 3);
    h.run(`
        playbackResumeFromSelection = true;
        requestAudioPlayback(btns[1], "default", "a1.wav", row);
    `);
    assert.equal(h.get("playbackState.index"), 1);
    await waitUntil(() => h.get("playbackState.phase") === "idle");
    // Items 1 and 2 played; item 0 (before the click) never did.
    assert.equal(h.get("audioCtx.sources.length"), 2);
    assert.notEqual(h.get("playbackState.mode"), "sequence"); // transport retired at the tail
    assert.equal(h.get("document.querySelectorAll('.audio-item-active').length"), 0);
    // The clicked bubble was highlighted for the sequence's duration.
    assert.ok(h.speakingCalls.some((c) => c[0] === "begin" && c[1] === "m1"));
    assert.ok(h.speakingCalls.some((c) => c[0] === "end" && c[1] === "m1"));
});

test("a restart-full-sequence click plays from the clicked item through the tail, then retires", async () => {
    const h = createHarness();
    h.audioCtx.sourceDelayMs = 20;
    buildSequenceRow(h, 3);
    h.run(`
        playbackRestartFullSequence = true;
        requestAudioPlayback(btns[1], "default", "a1.wav", row);
    `);
    assert.equal(h.get("playbackState.index"), 1);
    await waitUntil(() => h.get("playbackState.phase") === "idle");
    // Items 1 and 2 played; item 0 (before the click) never did — the
    // selection is honoured under R5-alone exactly as under R6 (the
    // refresh-restart bug fix: start-at-0 silently ignored the selection).
    assert.equal(h.get("audioCtx.sources.length"), 2);
    assert.notEqual(h.get("playbackState.mode"), "sequence"); // transport retired at the tail
    assert.equal(h.get("document.querySelectorAll('.audio-item-active').length"), 0);
    // The clicked bubble was highlighted for the sequence's duration.
    assert.ok(h.speakingCalls.some((c) => c[0] === "begin" && c[1] === "m1"));
    assert.ok(h.speakingCalls.some((c) => c[0] === "end" && c[1] === "m1"));
});

test("cancelActiveTransport during a sequence stops it (session guard)", async () => {
    const h = createHarness();
    h.audioCtx.sourceDelayMs = 500;
    buildSequenceRow(h, 3);
    h.run(`
        playbackResumeFromSelection = true;
        requestAudioPlayback(btns[0], "default", "a0.wav", row);
    `);
    // audioCtx is created lazily by the first fetch — guard the poll.
    await waitUntil(() => h.get("audioCtx ? audioCtx.sources.length : 0") >= 1);
    const started = h.get("audioCtx.sources.length");
    h.run("cancelActiveTransport()");
    await waitUntil(() => h.get("playbackState.phase") === "idle");
    await sleep(80); // give a stale continuation every chance to run
    assert.equal(h.get("audioCtx.sources.length"), started); // sequence did NOT advance
    assert.equal(h.get("audioCtx.state"), "running"); // context never left the running state
});

test("startSequenceFromClick falls back to single-item replay for a buttonless row", () => {
    const h = createHarness();
    h.run(`
        playbackRestartFullSequence = true;
        const row = document.createElement("div");
        const b = document.createElement("button");
        b.className = "audio-play-btn"; // NOT a child of the row
        requestAudioPlayback(b, "default", "a0.wav", row);
    `);
    assert.equal(h.persistedCalls.length, 1);
    assert.equal(h.get("playbackState.phase"), "idle");
});

test("a sequence started while stop-muted lifts the mute so Stop still works mid-sequence", () => {
    const h = createHarness();
    h.audioCtx.sourceDelayMs = 500; // keep the sequence mid-play for the assertions
    buildSequenceRow(h, 3);
    // Engage the stop mute first (vanilla stop semantics).
    h.run("stopAudioPlayback()");
    assert.equal(h.get("audioPlaybackStopped"), true);
    h.run(`
        playbackRestartFullSequence = true;
        requestAudioPlayback(btns[1], "default", "a1.wav", row);
    `);
    // The sequence IS the "user clicked a replay button" the mute yields to
    // (playPersistedAudio's contract, chat.js). Without the lift, stop-
    // AudioPlayback()'s mute-once early return would leave an enabled-but-
    // dead Stop button for the whole sequence (visual QA defect D2).
    assert.equal(h.get("audioPlaybackStopped"), false);
    assert.equal(h.get("playbackState.mode"), "sequence");
    assert.equal(h.get("playbackState.phase"), "playing");
    // With the mute lifted, Stop now actually stops the running sequence:
    // it re-engages the mute AND clears the transport (session bump), so
    // the sequence loop's session guard cannot resurrect it.
    h.run("stopAudioPlayback()");
    assert.equal(h.get("audioPlaybackStopped"), true);
    assert.equal(h.get("playbackState.phase"), "idle");
    assert.equal(h.get("activeAudioSources.size"), 0);
});

// --- Selection precedence: settings-combination matrix, clickedIndex,
// persisted-row click path (docs/BUG-refresh-sequence-restart.md AC1/AC3/AC6)

test("settings-combination matrix: every sequence-starting combo begins at the clicked item", () => {
    // OFF/OFF -> legacy single-item replay of the clicked file (no transport).
    // R5 alone / R6 alone / both ON -> sequence AT the clicked index. The
    // refresh-restart bug was exactly the R5-alone cell starting at 0.
    const combos = [
        { r5: false, r6: false, single: true },
        { r5: true, r6: false, single: false },
        { r5: false, r6: true, single: false },
        { r5: true, r6: true, single: false },
    ];
    for (const c of combos) {
        const h = createHarness();
        h.audioCtx.sourceDelayMs = 500; // keep any sequence mid-play for cleanup
        buildSequenceRow(h, 3);
        h.run(`playbackRestartFullSequence = ${c.r5}; playbackResumeFromSelection = ${c.r6};`);
        h.run(`requestAudioPlayback(btns[1], "default", "a1.wav", row)`);
        if (c.single) {
            assert.equal(h.persistedCalls.length, 1, `combo R5=${c.r5} R6=${c.r6} should replay the single clicked file`);
            assert.equal(h.persistedCalls[0][1], "a1.wav");
            assert.equal(h.get("playbackState.phase"), "idle");
        } else {
            assert.equal(h.persistedCalls.length, 0, `combo R5=${c.r5} R6=${c.r6} should start a sequence`);
            assert.equal(h.get("playbackState.mode"), "sequence");
            assert.equal(h.get("playbackState.index"), 1, `combo R5=${c.r5} R6=${c.r6}: sequence must start at the clicked item`);
            assert.equal(h.get("playbackState.items.length"), 3);
        }
        h.run("cancelActiveTransport()"); // cleanup: no floating source
    }
});

test("clickedIndex follows the clicked button: every position starts at its own index", () => {
    const h = createHarness();
    h.audioCtx.sourceDelayMs = 500;
    buildSequenceRow(h, 3);
    h.run("playbackResumeFromSelection = true;");
    for (const i of [0, 1, 2]) {
        h.run(`requestAudioPlayback(btns[${i}], "default", "a${i}.wav", row)`);
        assert.equal(h.get("playbackState.index"), i);
        h.run("cancelActiveTransport()");
    }
});

test("persisted-row click path: the chat.js handler shape resolves through a dispatched click", () => {
    // chat.js wires EVERY persisted/live button identically (user :805,
    // assistant :866, live assistant :1002, live user :1040):
    //   playBtn.addEventListener("click", () => requestAudioPlayback(playBtn, room, file, row))
    // Reproduce that closure shape on a renderer-built row and fire the
    // stored listener like a browser click: the sequence must start at the
    // clicked button's own index — the clickedIndex computation resolves on
    // rows built the way appendPersisted*Bubble builds them (the refresh
    // rebuild renders exactly these rows).
    const h = createHarness();
    h.audioCtx.sourceDelayMs = 500;
    h.run(`
        globalThis.row = document.createElement("div");
        row.dataset.messageId = "m1";
        const container = document.createElement("div");
        container.className = "message-audio";
        row.appendChild(container);
        for (let i = 0; i < 3; i++) {
            const b = document.createElement("button");
            b.className = "audio-play-btn";
            b.dataset.audioFile = "a" + i + ".wav";
            b.addEventListener("click", () => requestAudioPlayback(b, "default", "a" + i + ".wav", row));
            container.appendChild(b);
        }
        playbackResumeFromSelection = true;
        const btns = [...container.querySelectorAll(".audio-play-btn")];
        btns[1].dispatchEvent(new Event("click")); // dispatch the middle button's click
    `);
    assert.equal(h.get("playbackState.mode"), "sequence");
    assert.equal(h.get("playbackState.index"), 1);
    assert.equal(h.get("playbackState.messageId"), "m1");
    h.run("cancelActiveTransport()");
});

test("chat.js wires persisted AND live buttons through the same requestAudioPlayback shape", () => {
    // Source contract: all four call sites must pass the BUTTON ELEMENT as
    // the first argument and the ROW as the last — that identity is what
    // makes clickedIndex resolve. A site passing anything else would
    // degrade every click on that path to the -1 single-item fallback
    // (the silent-selection-loss shape this suite now guards).
    const chat = fs.readFileSync(path.join(STATIC_DIR, "chat.js"), "utf8");
    const wires = chat.match(/requestAudioPlayback\(playBtn, [^)]+, row\)/g) || [];
    assert.ok(wires.length >= 4, `expected >=4 requestAudioPlayback(playBtn, ..., row) call sites, found ${wires.length}`);
    for (const w of wires) {
        assert.ok(w.startsWith("requestAudioPlayback(playBtn,"));
        assert.ok(w.endsWith(", row)"));
    }
});

// --- R1/E2 CSS contract (chunk 4) ------------------------------------------

test("style.css defines the illuminator in all four themes via variables only", () => {
    const css = fs.readFileSync(path.join(STATIC_DIR, "style.css"), "utf8");
    // One --audio-item-glow token per theme block: dark (:root), light,
    // matrix, blues. A missing theme would fall back to the dark glow.
    assert.equal((css.match(/--audio-item-glow:/g) || []).length, 4);
    assert.ok(css.includes(".audio-play-btn.audio-item-active"));
    assert.ok(css.includes(".audio-play-btn.audio-item-paused"));
    assert.ok(css.includes("@keyframes audio-item-paused-pulse"));
    // The active rule colours itself from theme variables only (R1:
    // "no hard-coded colors") — accent background + glow token.
    const activeRule = css.slice(css.indexOf(".audio-play-btn.audio-item-active"));
    assert.ok(activeRule.includes("var(--accent)"));
    assert.ok(activeRule.includes("var(--audio-item-glow)"));
});

test("style.css paints every disabled-able topbar button (R8 visual obviousness)", () => {
    const css = fs.readFileSync(path.join(STATIC_DIR, "style.css"), "utf8");
    // One shared :disabled rule listing stop + the three transport
    // buttons. A missing selector would leave that button looking
    // clickable while disabled — the defect this test locks out (spec
    // R8: "disabled states must be visually obvious"; R2: mirror the
    // stop button's enable/disable discipline).
    const m = css.match(/#btn-stop-audio:disabled\s*,\s*#btn-skip-back:disabled\s*,\s*#btn-pause-play:disabled\s*,\s*#btn-skip-forward:disabled\s*\{([^}]*)\}/);
    assert.ok(m, "shared :disabled rule covers stop + three transport buttons");
    assert.ok(m[1].includes("opacity: 0.35"));
    assert.ok(m[1].includes("cursor: not-allowed"));
});

// --- Chunk 5: header transport buttons (R2-R4, R8) --------------------------

test("togglePausePlayback toggles pause/resume and is a no-op when idle", () => {
    const h = createHarness();
    h.run("noteLivePlaybackStart({ messageId: 'm1', buffer: { id: 's0' } });");
    assert.equal(h.get("playbackState.phase"), "playing");
    h.run("togglePausePlayback()");
    assert.equal(h.get("playbackState.phase"), "paused");
    h.run("togglePausePlayback()");
    assert.equal(h.get("playbackState.phase"), "playing");
    h.run("clearPlaybackTransport()");
    h.run("togglePausePlayback()"); // idle: no-op, no throw
    assert.equal(h.get("playbackState.phase"), "idle");
});

test("updateTransportButtonUI mirrors state: disabled idle, icon+title+E1 position active (R2/R8)", () => {
    const h = createHarness();
    h.run("updateTransportButtonUI()");
    // Idle: all three disabled. The STOP button's own UI is updateStopButtonUI()'s
    // alone (R7) — this function never touches it.
    assert.equal(h.get("pausePlayBtn.disabled"), true);
    assert.equal(h.get("skipBackBtn.disabled"), true);
    assert.equal(h.get("skipForwardBtn.disabled"), true);
    assert.equal(h.get("pausePlayBtn.innerHTML"), "\u23F8\uFE0E");

    h.run("noteLivePlaybackStart({ messageId: 'm1', buffer: { id: 's0' } });");
    h.run("noteLivePlaybackStart({ messageId: 'm1', buffer: { id: 's1' } });");
    assert.equal(h.get("pausePlayBtn.disabled"), false);
    assert.equal(h.get("skipBackBtn.disabled"), false);
    assert.equal(h.get("skipForwardBtn.disabled"), false);
    // E1 position tooltip, live-updated (sentence 2 of 2 at this point).
    assert.equal(h.get("pausePlayBtn.title"), "Pause playback — sentence 2 of 2");
    assert.equal(h.get("skipBackBtn.title"), "Previous sentence (restarts current) — sentence 2 of 2");
    assert.equal(h.get("skipForwardBtn.title"), "Next sentence — sentence 2 of 2");
    // R8: aria-label mirrors the title on every button.
    assert.equal(h.get("pausePlayBtn['aria-label']"), h.get("pausePlayBtn.title"));
    assert.equal(h.get("skipBackBtn['aria-label']"), h.get("skipBackBtn.title"));
    assert.equal(h.get("skipForwardBtn['aria-label']"), h.get("skipForwardBtn.title"));

    h.run("pausePlayback()");
    assert.equal(h.get("pausePlayBtn.innerHTML"), "\u25B6\uFE0E"); // ▶ while paused (text presentation pinned)
    assert.equal(h.get("pausePlayBtn.title"), "Resume playback — sentence 2 of 2");
    assert.equal(h.get("pausePlayBtn.disabled"), false); // paused stays enabled (R2)

    h.run("clearPlaybackTransport()");
    assert.equal(h.get("pausePlayBtn.disabled"), true); // back to disabled
    assert.equal(h.get("pausePlayBtn.title"), "Pause playback"); // position gone
});
