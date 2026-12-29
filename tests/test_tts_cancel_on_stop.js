/**
 * test_tts_cancel_on_stop.js — Regression tests for the cancel-on-stop
 * TTS option (docs/feature_cancel_tts_on_stop.md; static/tts.js +
 * static/state.js + the settings wiring in static/settings.js /
 * static/app.js / templates/index.html).
 *
 * Run with plain Node (Node 20+, no npm packages, no network):
 *
 *     node tests/test_tts_cancel_on_stop.js
 *
 * The stop button's DEFAULT is still the temporary mute
 * (docs/feature_stop_button.md, pinned by tests/test_stop_button.js).
 * With the new tts.cancel_generation_on_stop setting ON, clicking stop
 * ADDITIONALLY cancels the current response's TTS work. Invariants under
 * test:
 *
 * 1. Setting ON + stop: the stopped message's queued sentences are
 *    dropped from all three pipeline queues (audioQueue,
 *    ttsRequestQueue, audioBufferQueue) — they never reach /api/tts —
 *    while OTHER responders' queued items survive (the cancel says
 *    nothing about them; issue #174's belongsToMessage rule).
 * 2. Setting ON + stop: in-flight /api/tts fetches of the stopped
 *    message are aborted through their AbortControllers (the fetch
 *    rejects with an "AbortError", the pipeline recognises it via
 *    isAbortError and owes neither a retry nor a verdict), and the
 *    registry forgets settled fetches — a later stop can never abort a
 *    fetch that already completed.
 * 3. Setting ON + stop: sentences that arrive AFTER the cancel never
 *    reach /api/tts (the enqueue gate), and the gate needs BOTH the
 *    flag and the mute — with the option ON but no stop clicked, TTS
 *    generates exactly as before (the first reply of a session must
 *    never be gated by the setting alone).
 * 4. NOT sticky: the cancellation is lifted by the next user prompt
 *    (exercised through the REAL sendMessage() with a stubbed /api/chat
 *    SSE stream) and by a replay click — the next interaction's TTS
 *    generates and plays like normal, under the setting still ON.
 * 5. Cancelled messages keep their text; audio that FULLY arrived
 *    before the cancel stays persisted and replayable (its replay
 *    button survives, a replay click plays it), while the cancelled
 *    reply's unplayed buffers are discarded — no dangling replay
 *    button, no stuck queue state.
 * 6. Setting OFF: byte-for-byte the old mute-only stop — items queued
 *    after stop are still fetched and persisted (replay buttons), no
 *    fetch ever carries an AbortSignal, and the registry stays empty.
 *
 * How it works: the browser scripts share globals (no ES modules), so
 * each test evaluates them in a fresh vm.Context against a minimal DOM
 * stub, a fake AudioContext, and stubbed fetch/uploadAudio/getAudioUrl —
 * the same technique as tests/test_stop_button.js. Two adaptations for
 * this feature: the fetch stub hands the route's options through (so a
 * route can inspect options.signal and abort the request like the real
 * fetch does), and the sandbox carries Node's AbortController — a vm
 * context has no host globals of its own.
 *
 * NOTE: this file is intentionally NOT part of the pytest suite (which
 * must run with nothing but Python installed). Run it alongside:
 *     python3 -m pytest
 *     node tests/test_tts_cancel_on_stop.js
 */

"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const STATIC_DIR = path.join(__dirname, "..", "static");
const TEMPLATE = path.join(__dirname, "..", "templates", "index.html");
// Load order mirrors templates/index.html: state, utils, tts, chat.
const APP_SCRIPTS = ["state.js", "utils.js", "tts.js", "chat.js"];

/* ==========================================================================
    DOM / browser stubs (same shape as tests/test_stop_button.js)
    ========================================================================== */

/**
 * Minimal stand-in for an HTMLElement: classList (with a className
 * accessor that stays in sync), dataset, children with parent tracking,
 * and querySelector — an explicit link map for attribute selectors plus
 * a recursive descendant scan for simple ".class" selectors.
 */
function makeFakeElement(id) {
    const classSet = new Set();
    const childSelectors = new Map(); // querySelector arg -> element

    const el = {
        id,
        textContent: "",
        value: "",
        disabled: false,
        style: {},
        dataset: {},
        children: [],
        parent: null,
        scrollTop: 0,
        scrollHeight: 0,
        addEventListener() {},
        dispatchEvent() {},
        setAttribute() {},
        focus() {},
        appendChild(child) {
            child.parent = el;
            el.children.push(child);
            return child;
        },
        insertBefore(child, ref) {
            const i = el.children.indexOf(ref);
            if (i === -1) el.children.push(child);
            else el.children.splice(i, 0, child);
            child.parent = el;
            return child;
        },
        remove() {
            if (el.parent) {
                const i = el.parent.children.indexOf(el);
                if (i !== -1) el.parent.children.splice(i, 1);
                el.parent = null;
            }
        },
        replaceWith(newEl) {
            if (!el.parent) return newEl;
            const i = el.parent.children.indexOf(el);
            if (i === -1) return newEl;
            el.parent.children[i] = newEl;
            newEl.parent = el.parent;
            el.parent = null;
            return newEl;
        },
        querySelector(sel) {
            const linked = childSelectors.get(sel);
            if (linked) return linked;
            if (sel.startsWith(".")) {
                const cls = sel.slice(1);
                const find = (node) => {
                    if (node.classList && node.classList.contains(cls)) return node;
                    for (const child of node.children) {
                        const found = find(child);
                        if (found) return found;
                    }
                    return null;
                };
                for (const child of el.children) {
                    const found = find(child);
                    if (found) return found;
                }
            }
            return null;
        },
        // Test helper: what querySelector(sel) should return.
        linkChildSelector(sel, child) {
            childSelectors.set(sel, child);
        },
    };

    Object.defineProperty(el, "className", {
        get: () => [...classSet].join(" "),
        set: (v) => {
            classSet.clear();
            String(v).split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
        },
    });

    el.classList = {
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
        contains: (c) => classSet.has(c),
        toggle(c, force) {
            const want = force === undefined ? !classSet.has(c) : !!force;
            if (want) classSet.add(c);
            else classSet.delete(c);
            return want;
        },
    };

    return el;
}

/**
 * Fake Web Audio: decodeAudioData always succeeds, and each BufferSource
 * ends after ctx.sourceDelayMs UNLESS stopped: stop() cancels the natural
 * end and fires onended on a later tick (the Web Audio spec's rule —
 * onended is the single cleanup path).
 */
function makeFakeAudioContext() {
    const ctx = {
        destination: {},
        sourceDelayMs: 50,
        sources: [],
        decodeAudioData: async (buffer) => ({
            fake: true,
            bytes: buffer ? buffer.byteLength : 0,
        }),
        createBufferSource() {
            const source = {
                buffer: null,
                connected: false,
                started: false,
                ended: false,
                stopped: false,
                onended: null,
                _endTimer: null,
                connect() {
                    this.connected = true;
                },
                start() {
                    this.started = true;
                    this._endTimer = setTimeout(() => {
                        source.ended = true;
                        if (source.onended) source.onended();
                    }, ctx.sourceDelayMs);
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
                    setTimeout(() => {
                        source.ended = true;
                        if (source.onended) source.onended();
                    }, 0);
                },
            };
            ctx.sources.push(source);
            return source;
        },
    };
    return ctx;
}

/** Minimal fetch Response stand-in. */
function jsonResponse(payload) {
    return { ok: true, status: 200, json: async () => payload };
}

/**
 * Canned /api/tts success response. The payload content is irrelevant:
 * the fake decodeAudioData accepts anything.
 */
function ttsResponse() {
    return jsonResponse({
        audio_base64: Buffer.from("fake-wav-bytes").toString("base64"),
        sample_rate: 24000,
    });
}

/** Canned persisted-audio file response. */
function audioFileResponse() {
    return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
}

/**
 * A /api/tts route that NEVER resolves on its own: it hangs until the
 * request's AbortSignal fires, then rejects the way the real fetch does
 * — a DOMException named "AbortError" (here: a plain Error carrying the
 * same name, which is all isAbortError() reads). `aborted` collects the
 * signals it saw abort, so a test can assert the abort landed.
 */
function abortableTtsRoute(aborted) {
    return (options) => {
        return new Promise((resolve, reject) => {
            const signal = options && options.signal;
            const rejectAbort = () => {
                aborted.push(signal);
                const err = new Error("This operation was aborted.");
                err.name = "AbortError";
                reject(err);
            };
            if (!signal) {
                // No signal means the option was off — this route would
                // then hang the pipeline forever; fail loudly instead.
                resolve(ttsResponse());
                return;
            }
            if (signal.aborted) {
                rejectAbort();
                return;
            }
            signal.addEventListener("abort", rejectAbort);
        });
    };
}

/**
 * Canned /api/chat SSE response: every event is emitted in one chunk,
 * matching the wire format the real server uses ("data: <JSON>\n\n").
 */
function sseResponse(events) {
    const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    return {
        ok: true,
        status: 200,
        body: {
            getReader() {
                let sent = false;
                return {
                    read: async () => {
                        if (!sent) {
                            sent = true;
                            return { done: false, value: new TextEncoder().encode(payload) };
                        }
                        return { done: true, value: undefined };
                    },
                };
            },
        },
    };
}

/**
 * Build the sandbox for one test: fresh DOM elements, a fake
 * AudioContext, a fetch stub with per-URL routes (the route receives the
 * fetch OPTIONS, so a route can inspect the AbortSignal), and stubs for
 * the persistence.js / browser globals the loaded scripts rely on.
 * AbortController is handed in explicitly: a fresh vm.Context carries no
 * host globals of its own.
 */
function createHarness() {
    const elements = new Map();
    const elementById = (id) => {
        if (!elements.has(id)) elements.set(id, makeFakeElement(id));
        return elements.get(id);
    };

    const documentStub = {
        getElementById: elementById,
        createElement: (tag) => {
            const el = makeFakeElement(`created-${tag}`);
            el.tagName = tag;
            return el;
        },
        querySelector: (sel) => documentStub.querySelectorRoutes.get(sel) || null,
        querySelectorAll: () => [],
        querySelectorRoutes: new Map(),
    };

    // getWhoAnswers() (chat.js) always queries the checked "who answers"
    // radio; point it at "random" so the real sendMessage() runs without
    // persona.js (whose sidebar helpers it would otherwise hit).
    const whoRadio = makeFakeElement("who-radio");
    whoRadio.value = "random";
    documentStub.querySelectorRoutes.set('input[name="who_answers"]:checked', whoRadio);

    const audioCtx = makeFakeAudioContext();

    const fetchStub = async (url, options = {}) => {
        const u = String(url);
        const method = (options && options.method) || "GET";
        fetchStub.calls.push({
            url: u,
            method,
            body: options ? options.body : undefined,
            signal: options ? options.signal : undefined,
        });
        const route = fetchStub.routes.get(u) || fetchStub.routes.get("*");
        return route ? route(options) : jsonResponse({});
    };
    fetchStub.calls = [];
    fetchStub.routes = new Map();

    const uploadAudioCalls = [];
    const sandbox = {
        console,
        document: documentStub,
        fetch: fetchStub,
        atob: (s) => Buffer.from(s, "base64").toString("latin1"),
        requestAnimationFrame: () => 0,
        // The vm context has no timers; the app code uses setTimeout for
        // the inter-sentence gap and the queue re-entry delays.
        setTimeout,
        clearTimeout,
        // Node's real AbortController: the app only constructs one and
        // reads .signal — the stub fetch is what observes the abort.
        AbortController,
        // sendMessage() generates the user message ID with
        // generateMessageId() (utils.js), which uses crypto.randomUUID()
        // when it exists.
        crypto,
        TextDecoder,
        TextEncoder,
        // state.js declares `let audioCtx = null`; the scripts' lazy init
        // reads window.AudioContext, which hands back this fake.
        window: {
            AudioContext: function FakeAudioContext() {
                return audioCtx;
            },
        },
        // Defined in persistence.js (not loaded here).
        uploadAudio: async (room, messageId, audioBase64, mimeType) => {
            uploadAudioCalls.push({ room, messageId, audioBase64, mimeType });
            return { filename: `${String(messageId).slice(0, 8)}_0.wav` };
        },
        getAudioUrl: (room, filename) => `/api/persist/audio/${room}/${filename}`,
    };

    vm.createContext(sandbox);
    for (const file of APP_SCRIPTS) {
        vm.runInContext(fs.readFileSync(path.join(STATIC_DIR, file), "utf8"), sandbox, {
            filename: file,
        });
    }
    // The stop button ships with the `disabled` attribute in
    // templates/index.html (no audio plays at page load); mirror that
    // initial DOM state.
    vm.runInContext("stopAudioBtn.disabled = true", sandbox);

    return {
        sandbox,
        elementById,
        messagesEl: elementById("messages"),
        audioCtx,
        fetchStub,
        uploadAudioCalls,
        /** Evaluate an expression inside the app context (reaches let/const globals). */
        get(expression) {
            return vm.runInContext(`(() => (${expression}))()`, sandbox);
        },
        /** Run a statement inside the app context. */
        run(statement) {
            return vm.runInContext(statement, sandbox);
        },
    };
}

/* ==========================================================================
    Test helpers
    ========================================================================== */

/**
 * Build a message row stub and register it in the messages container
 * under every selector the app uses to find rows by message ID.
 */
function linkRow(h, messageId) {
    const row = makeFakeElement(`row-${messageId}`);
    row.dataset.messageId = messageId;
    // .bubble-content is what the addAudioButtonTo* helpers dig into when
    // the (stubbed) upload resolves, and where the .tts-note verdict line
    // lands. It is also pushed into the row's children so the descendant
    // scans below can reach the injected containers.
    const content = makeFakeElement(`content-${messageId}`);
    content.className = "bubble-content";
    content.parent = row;
    row.children.push(content);
    row.linkChildSelector(".bubble-content", content);
    h.messagesEl.linkChildSelector(`.message-row[data-message-id="${messageId}"]`, row);
    h.messagesEl.linkChildSelector(`.message-row.assistant[data-message-id="${messageId}"]`, row);
    h.messagesEl.linkChildSelector(`.message-row.user[data-message-id="${messageId}"]`, row);
    return row;
}

/** Count descendants of `row` carrying `cls` (replay buttons, .tts-note lines). */
function countClassIn(row, cls) {
    let n = 0;
    const scan = (node) => {
        for (const child of node.children) {
            if (child.classList && child.classList.contains(cls)) n += 1;
            scan(child);
        }
    };
    scan(row);
    return n;
}

/** The replay buttons injected under a row's bubble. */
function countAudioButtons(row) {
    return countClassIn(row, "audio-play-btn");
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll until fn() is truthy (the fake audio timers make exact awaits racy). */
async function waitUntil(fn, timeoutMs = 2000, stepMs = 5) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (fn()) return;
        if (Date.now() > deadline) throw new Error("waitUntil timed out");
        await sleep(stepMs);
    }
}

/**
 * One persona in the room, TTS on, and the "start" event's persona
 * pre-selected in the sidebar — so handleSSEEvent() never reaches
 * highlightSelectedPersona() (persona.js is not loaded here).
 */
function seedChatState(h) {
    h.run("personas = [{ name: 'Al', tts_capable: true, avatar_color: '#f00' }]");
    h.run("selectedPersona = 'Al'");
    h.run("roomPersonas = { default: ['Al'] }");
    h.run("ttsEnabled = true");
}

/** The setting OFF — the pre-feature default. */
function settingOff(h) {
    h.run("ttsCancelOnStop = false");
}

/** The setting ON — the Captain's new option. */
function settingOn(h) {
    h.run("ttsCancelOnStop = true");
}

/* ==========================================================================
    Wiring: the modal row, the collect/apply paths, the default
    ========================================================================== */

test("the settings modal ships the cancel-on-stop row, unchecked by default", () => {
    // GIVEN the modal markup,
    const html = fs.readFileSync(TEMPLATE, "utf8");

    // THEN the option exists as its own row with the documented id...
    const match = html.match(/<input[^>]*id="sf-tts-cancel-on-stop"[^>]*>/);
    assert.ok(match, "templates/index.html must carry the sf-tts-cancel-on-stop input");

    // ...as a checkbox...
    assert.match(match[0], /type="checkbox"/, "the option is a checkbox row");

    // ...and it is OFF by default: no `checked` attribute ships with it
    // (spec item 1 — the Captain's "off by default", client side).
    assert.ok(
        !/\bchecked\b/.test(match[0]),
        "the checkbox must not ship checked — the setting defaults to false"
    );
});

test("settings.js collects and populates the flag; app.js applies it at page load", () => {
    // GIVEN the settings script and the startup script,
    const settingsJs = fs.readFileSync(path.join(STATIC_DIR, "settings.js"), "utf8");
    const appJs = fs.readFileSync(path.join(STATIC_DIR, "app.js"), "utf8");
    const stateJs = fs.readFileSync(path.join(STATIC_DIR, "state.js"), "utf8");

    // THEN the form row is read into the PUT's tts section (the existing
    // settings mechanism — spec item 2, not an ad-hoc endpoint)...
    assert.match(
        settingsJs,
        /cancel_generation_on_stop:\s*sfTtsCancelOnStop\.checked/,
        "collectSettingsFromForm() must send the checkbox into the tts section"
    );
    // ...the saved state repopulates the checkbox when the modal opens...
    assert.match(
        settingsJs,
        /sfTtsCancelOnStop\.checked\s*=\s*data\.tts\.cancel_generation_on_stop/,
        "populateSettingsForm() must restore the checkbox from the payload"
    );
    // ...and the save path re-applies the runtime flag from the response,
    // same source as ttsStreaming (the page runs with what it just saved).
    assert.match(
        settingsJs,
        /ttsCancelOnStop\s*=\s*data\.tts\.cancel_generation_on_stop/,
        "submitSettings() must apply the saved flag to the runtime state"
    );
    // Page load applies the SAVED setting too (a reload must not reset the
    // option), with a strict === true so an absent field keeps the old
    // mute-only stop.
    assert.match(
        appJs,
        /ttsCancelOnStop\s*=\s*data\.tts\.cancel_generation_on_stop\s*===\s*true/,
        "loadGeneralSettings() must apply the saved flag on page load"
    );
    // The runtime flag defaults to false in state.js (spec item 1).
    assert.match(
        stateJs,
        /let\s+ttsCancelOnStop\s*=\s*false/,
        "state.js must declare the runtime flag defaulting to false"
    );
});

/* ==========================================================================
    Setting ON: queue teardown, in-flight abort, enqueue gate
    ========================================================================== */

test("setting ON + stop: the stopped reply's queued sentences are dropped from all three queues; other responders survive", () => {
    const h = createHarness();
    settingOn(h);
    const rowB = linkRow(h, "B"); // B's work continues; its replay button needs a row

    // GIVEN sentences queued for two responders — the stopped one (A) and
    // another (B) — sitting in all three pipeline queues,
    h.run(
        "audioQueue.push({ personaName: 'Al', text: 'A1.', messageId: 'A' });" +
        "audioQueue.push({ personaName: 'Bo', text: 'B1.', messageId: 'B' });" +
        "ttsRequestQueue.push({ personaName: 'Al', text: 'A2.', messageId: 'A' });" +
        "ttsRequestQueue.push({ personaName: 'Bo', text: 'B2.', messageId: 'B' });" +
        "audioBufferQueue.push({ buffer: { fake: 1 }, messageId: 'A' });" +
        "audioBufferQueue.push({ buffer: { fake: 2 }, messageId: 'B' });" +
        "currentAssistantMessageId = 'A';"
    );

    // WHEN the user clicks stop,
    h.sandbox.stopAudioPlayback();

    // THEN every queue of the stopped message is cleared...
    // (join, not deepEqual: map() inside the vm context returns a
    // different realm's Array, which strict deepEqual refuses.)
    assert.equal(
        h.get("audioQueue.map((i) => i.messageId).join(',')"),
        "B",
        "A's playback-queue item must be dropped"
    );
    assert.equal(
        h.get("ttsRequestQueue.map((i) => i.messageId).join(',')"),
        "B",
        "A's fetch-queue items must be dropped"
    );
    assert.equal(
        h.get("audioBufferQueue.map((i) => i.messageId).join(',')"),
        "B",
        "A's decoded-but-unplayed buffers must be discarded"
    );

    // ...the mute still engaged (stop does both jobs)...
    assert.equal(h.get("audioPlaybackStopped"), true);

    // ...and B's queued work is untouched: the cancel says nothing about
    // another responder, so its sentence still goes out and is persisted
    // (muted playback, per the stop-button doc).
    h.fetchStub.routes.set("/api/tts", ttsResponse);
    h.run("processTTSRequests();");
    return waitUntil(() => h.uploadAudioCalls.some((c) => c.messageId === "B")).then(async () => {
        assert.ok(
            h.uploadAudioCalls.every((c) => c.messageId === "B"),
            "the stopped message must not fetch anything after the cancel"
        );
        // ...and its audio is persisted with a replay button, like any
        // other reply (the cancel never reached it).
        await waitUntil(() => countAudioButtons(rowB) === 1);
    });
});

test("setting ON + stop: in-flight /api/tts fetches of the stopped reply are aborted, cleanly", async () => {
    const h = createHarness();
    settingOn(h);
    const rowA = linkRow(h, "A");
    const abortedSignals = [];
    h.fetchStub.routes.set("/api/tts", abortableTtsRoute(abortedSignals));

    // GIVEN a streaming sentence of the current reply is in flight,
    h.run("currentAssistantMessageId = 'A';");
    h.run(
        "ttsRequestQueue.push({ personaName: 'Al', text: 'One.', messageId: 'A' });" +
        "processTTSRequests();"
    );
    await waitUntil(() => h.fetchStub.calls.some((c) => c.url === "/api/tts"));

    // WHEN the user clicks stop,
    h.sandbox.stopAudioPlayback();

    // THEN the in-flight fetch's AbortSignal fired (the request was
    // aborted, not merely abandoned)...
    await waitUntil(() => abortedSignals.length === 1);
    assert.equal(abortedSignals[0].aborted, true);
    // ...the fetch carried a signal at all (the option is on)...
    const ttsCall = h.fetchStub.calls.find((c) => c.url === "/api/tts");
    assert.ok(ttsCall.signal, "with the option ON the fetch must carry an AbortSignal");

    // ...the AbortError is recognised and OWES NOTHING: no retry, no
    // verdict note under the bubble, no replay button, no persistence...
    await waitUntil(() => h.get("isFetchingTTS") === false);
    await sleep(150); // past the pipeline's re-entry delay
    assert.equal(h.get("ttsRequestQueue.length"), 0, "no stuck queue state behind the stop");
    assert.equal(h.fetchStub.calls.filter((c) => c.url === "/api/tts").length, 1,
        "an aborted fetch must not be retried");
    assert.equal(h.uploadAudioCalls.length, 0, "nothing may be persisted for the aborted sentence");
    assert.equal(countClassIn(rowA, "tts-note"), 0, "an abort is not a voice verdict");
    assert.equal(countAudioButtons(rowA), 0, "no dangling replay button for the cancelled reply");

    // ...and the registry forgot the settled fetch: a later stop can
    // never abort a fetch that already ended.
    assert.equal(h.get("ttsFetchAborts.size"), 0);
});

test("setting ON + stop: the playback queue's in-flight fetch is aborted the same way", async () => {
    const h = createHarness();
    settingOn(h);
    const rowA = linkRow(h, "A");
    const abortedSignals = [];
    h.fetchStub.routes.set("/api/tts", abortableTtsRoute(abortedSignals));

    // GIVEN a non-streaming item of the current reply is in flight...
    h.run("currentAssistantMessageId = 'A';");
    h.run("enqueueTTS('Al', 'Hello there.')");
    await waitUntil(() => h.fetchStub.calls.some((c) => c.url === "/api/tts"));

    // WHEN stop is clicked,
    h.sandbox.stopAudioPlayback();

    // THEN the fetch aborts and the playback pipeline settles clean.
    await waitUntil(() => abortedSignals.length === 1);
    await waitUntil(() => h.get("isPlayingAudio") === false);
    await sleep(150);
    assert.equal(h.get("audioQueue.length"), 0);
    assert.equal(h.audioCtx.sources.length, 0, "an aborted item must never start playback");
    assert.equal(h.uploadAudioCalls.length, 0);
    assert.equal(countAudioButtons(rowA), 0);
    assert.equal(h.get("ttsFetchAborts.size"), 0);
});

test("setting ON + stop: sentences arriving after the cancel never reach /api/tts", async () => {
    const h = createHarness();
    settingOn(h);

    // GIVEN the user stopped an (empty) reply — mute + cancel engaged,
    h.sandbox.stopAudioPlayback();
    assert.equal(h.get("audioPlaybackStopped"), true);

    // WHEN more sentences of the stopped response arrive (the LLM stream
    // keeps running — cancelling it is out of scope)...
    h.fetchStub.routes.set("/api/tts", ttsResponse);
    h.run("enqueueTTS('Al', 'Late sentence.')");
    h.run("enqueueStreamingTTS('Al', 'Late streamed sentence.')");

    // THEN neither reaches /api/tts and neither queue takes them.
    await sleep(250); // well past the queue's 100 ms re-entry slot
    assert.equal(
        h.fetchStub.calls.filter((c) => c.url === "/api/tts").length,
        0,
        "the enqueue gate must keep the stopped reply's sentences off the wire"
    );
    assert.equal(h.get("audioQueue.length"), 0);
    assert.equal(h.get("ttsRequestQueue.length"), 0);
});

test("the gate needs BOTH the flag and the mute: option ON without a stop generates TTS as before", async () => {
    const h = createHarness();
    settingOn(h);
    const rowA = linkRow(h, "A");
    h.fetchStub.routes.set("/api/tts", ttsResponse);

    // GIVEN the option is ON but NOBODY clicked stop (the first reply of
    // a session must never be gated by the setting alone)...
    assert.equal(h.get("audioPlaybackStopped"), false);

    // WHEN a sentence is enqueued,
    h.run("currentAssistantMessageId = 'A';");
    h.run("enqueueTTS('Al', 'Normal reply.')");

    // THEN it fetches, persists, and plays exactly as the old behavior.
    await waitUntil(() => h.uploadAudioCalls.some((c) => c.messageId === "A"));
    await waitUntil(() => h.audioCtx.sources.length === 1);
    assert.equal(countAudioButtons(rowA), 1);
});

/* ==========================================================================
    Setting ON: not sticky, arrived audio stays replayable
    ========================================================================== */

test("not sticky: a cancelled reply's next user prompt generates TTS like normal (real sendMessage)", async () => {
    const h = createHarness();
    settingOn(h);
    seedChatState(h);
    const rowOld = linkRow(h, "OLD1");
    const rowNew = linkRow(h, "NEW1");

    // GIVEN the previous reply is cancelled mid-flight by a stop...
    const abortedSignals = [];
    h.fetchStub.routes.set("/api/tts", abortableTtsRoute(abortedSignals));
    h.run("currentAssistantMessageId = 'OLD1';");
    h.run(
        "ttsRequestQueue.push({ personaName: 'Al', text: 'Old reply.', messageId: 'OLD1' });" +
        "processTTSRequests();"
    );
    await waitUntil(() => h.fetchStub.calls.some((c) => c.url === "/api/tts"));
    h.sandbox.stopAudioPlayback();
    await waitUntil(() => abortedSignals.length === 1);
    await waitUntil(() => h.get("isFetchingTTS") === false);

    // WHEN the user issues a new prompt (the real sendMessage() against
    // the stubbed SSE stream)...
    h.fetchStub.routes.set("/api/tts", ttsResponse);
    h.fetchStub.routes.set("/api/chat", () =>
        sseResponse([
            { type: "start", persona: "Al", message_id: "NEW1", user_message_id: "U1" },
            { type: "token", token: "Hi " },
            { type: "token", token: "there." },
            { type: "done", persona: "Al", text: "Hi there." },
            { type: "complete" },
        ])
    );
    h.elementById("message-input").value = "hello";
    h.sandbox.sendMessage();

    // THEN the mute clears immediately (the cancellation is not sticky)...
    assert.equal(h.get("audioPlaybackStopped"), false, "a sent user prompt must clear the mute");

    // ...and the NEW reply's TTS generates and plays like normal, with
    // the option still ON...
    await waitUntil(() => h.uploadAudioCalls.some((c) => c.messageId === "NEW1"));
    await waitUntil(() => h.audioCtx.sources.length === 1);
    await waitUntil(() => rowNew.classList.contains("speaking"));

    // ...while the cancelled reply got nothing: no persistence, no
    // replay button, no verdict line.
    await sleep(150);
    assert.ok(
        h.uploadAudioCalls.every((c) => c.messageId === "NEW1"),
        "the cancelled reply must not be persisted after the cancel"
    );
    assert.equal(countAudioButtons(rowOld), 0);
    assert.equal(countClassIn(rowOld, "tts-note"), 0);
    assert.equal(h.get("ttsFetchAborts.size"), 0, "the registry must not leak settled fetches");
});

test("arrived audio stays persisted and replayable; the cancelled reply's unplayed buffers are discarded", async () => {
    const h = createHarness();
    settingOn(h);
    const rowA = linkRow(h, "A");

    // GIVEN a reply whose audio FULLY arrived before any stop: it was
    // fetched, persisted, replay button injected, played...
    h.fetchStub.routes.set("/api/tts", ttsResponse);
    h.run("currentAssistantMessageId = 'A';");
    h.run("enqueueTTS('Al', 'Hello.')");
    await waitUntil(() => h.uploadAudioCalls.some((c) => c.messageId === "A"));
    await waitUntil(() => countAudioButtons(rowA) === 1);
    await waitUntil(() => h.audioCtx.sources.every((s) => s.ended));

    // WHEN a stop cancels a LATER in-flight sentence of another message
    // (the arrived audio belongs to nobody's cancel)...
    const rowB = linkRow(h, "B");
    const abortedSignals = [];
    h.fetchStub.routes.set("/api/tts", abortableTtsRoute(abortedSignals));
    h.run("currentAssistantMessageId = 'B';");
    h.run(
        "ttsRequestQueue.push({ personaName: 'Al', text: 'B sentence.', messageId: 'B' });" +
        "processTTSRequests();"
    );
    await waitUntil(() => h.fetchStub.calls.some((c) => c.url === "/api/tts"));
    h.sandbox.stopAudioPlayback();
    await waitUntil(() => abortedSignals.length === 1);
    await waitUntil(() => h.get("isFetchingTTS") === false);

    // THEN A's arrived audio is untouched: its replay button survives the
    // cancel, and a replay click (which lifts the mute, per the stop-button
    // doc) plays it — the decision documented in
    // docs/feature_cancel_tts_on_stop.md §6.
    assert.equal(countAudioButtons(rowA), 1, "arrived audio keeps its replay button");
    assert.equal(
        h.uploadAudioCalls.filter((c) => c.messageId === "A").length,
        1,
        "the cancel must not re-persist or drop the arrived audio"
    );
    assert.equal(countAudioButtons(rowB), 0, "the cancelled reply gets no dangling button");

    h.fetchStub.routes.set("/api/persist/audio/default/a_0.wav", audioFileResponse);
    h.sandbox.playPersistedAudio("default", "a_0.wav", rowA);
    assert.equal(h.get("audioPlaybackStopped"), false, "a replay click lifts the mute");
    await waitUntil(() => h.audioCtx.sources.length === 2);
    await waitUntil(() => rowA.classList.contains("speaking"));
});

/* ==========================================================================
    Setting OFF: byte-identical to the old mute-only stop
    ========================================================================== */

test("setting OFF + stop: mute only — later sentences still fetch and persist, no signal ever rides a fetch", async () => {
    const h = createHarness();
    settingOff(h);
    const rowA = linkRow(h, "A");
    h.fetchStub.routes.set("/api/tts", ttsResponse);

    // GIVEN the first item is playing...
    h.run("currentAssistantMessageId = 'A';");
    h.run("enqueueTTS('Al', 'One.')");
    await waitUntil(() => h.audioCtx.sources.length === 1);

    // WHEN the user clicks stop...
    h.sandbox.stopAudioPlayback();
    assert.equal(h.get("audioPlaybackStopped"), true);
    assert.equal(h.get("stopAudioBtn.disabled"), true);

    // THEN the old mute-only behavior holds, byte for byte: a sentence
    // enqueued AFTER the stop still reaches /api/tts and is persisted
    // (docs/feature_stop_button.md), the enqueue gate does not fire...
    h.run("enqueueTTS('Al', 'Two.')");
    await waitUntil(() => h.uploadAudioCalls.filter((c) => c.messageId === "A").length === 2);
    const uploads = h.uploadAudioCalls.filter((c) => c.messageId === "A");
    assert.equal(uploads.length, 2, "both sentences must be persisted (mute-only stop)");
    assert.equal(countAudioButtons(rowA), 2, "both get replay buttons");

    // ...no source ever plays the muted items...
    await sleep(250);
    assert.equal(h.audioCtx.sources.length, 1, "the muted item must not start a source");
    assert.equal(h.get("isPlayingAudio"), false);

    // ...and with the option OFF nothing ever registers an abort: every
    // fetch went out WITHOUT a signal, and the registry stayed empty.
    const ttsCalls = h.fetchStub.calls.filter((c) => c.url === "/api/tts");
    assert.equal(ttsCalls.length, 2);
    assert.ok(
        ttsCalls.every((c) => c.signal === undefined),
        "with the option OFF the fetch must carry no AbortSignal (byte-identical request)"
    );
    assert.equal(h.get("ttsFetchAborts.size"), 0, "the abort registry must stay empty when OFF");
});

test("setting OFF: a settled fetch is never abortable — the registry stays clean", async () => {
    const h = createHarness();
    settingOff(h);
    linkRow(h, "A"); // the settled fetch persists; its button needs a row
    h.fetchStub.routes.set("/api/tts", ttsResponse);

    // GIVEN a fetch completes while the option is off...
    h.run("currentAssistantMessageId = 'A';");
    h.run("enqueueTTS('Al', 'One.')");
    await waitUntil(() => h.uploadAudioCalls.length === 1);

    // THEN nothing was ever registered...
    assert.equal(h.get("ttsFetchAborts.size"), 0);

    // ...and a later stop cannot touch the settled work (no throw, no
    // effect on the persisted audio).
    h.sandbox.stopAudioPlayback();
    assert.equal(h.uploadAudioCalls.length, 1);
    assert.equal(h.get("ttsFetchAborts.size"), 0);
});