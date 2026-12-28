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
        appendChild(child) {
            el.children.push(child);
            child.parent = el;
            return child;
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
    const sandbox = {
        console,
        document: documentStub,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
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