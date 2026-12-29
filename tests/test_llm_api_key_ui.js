/**
 * test_llm_api_key_ui.js — Regression tests for the UI-managed LLM API
 * key wiring in the settings modal (static/settings.js + the
 * sfLlmApiKey* element refs in static/state.js + the key field in
 * templates/index.html).
 *
 * Run with plain Node (Node 20+, no npm packages, no network):
 *
 *     node tests/test_llm_api_key_ui.js
 *
 * What it locks in (docs/feature_api_key.md, spec items A1/A2/A6):
 *   - the password input is NEVER pre-filled with a stored key: opening
 *     the modal hits GET /api/settings/llm-api-key for the STATUS only,
 *     and the field always renders empty (the value is never fetched);
 *   - the status line says configured/no-key + source without ever
 *     revealing the value — even if the status payload were to carry a
 *     `value` field (a future endpoint regression), the rendered text
 *     must not contain it;
 *   - the Clear button is hidden for a no-key state and for an env-var
 *     key (the deployment env owns it — A6), and shown only for a stored
 *     file key;
 *   - Save sends the key through its OWN endpoint, trimmed, and ONLY
 *     when the input is non-blank: a blank or whitespace-only field
 *     issues no key request at all, and the key never rides the
 *     PUT /api/settings payload (it cannot leak into settings.yaml);
 *   - a rejected key (422) is reported in place — settings are saved,
 *     the modal stays open with the error;
 *   - the Clear button issues DELETE immediately (server state, not a
 *     form draft), reloads the status afterwards, and surfaces a
 *     failed DELETE without breaking the dialog;
 *   - close means cancel: a typed key is cleared from the DOM on close.
 *
 * How it works: the frontend scripts are browser globals (no ES modules),
 * so each test evaluates utils.js + state.js + tts-params.js + settings.js
 * in a fresh vm.Context against a minimal DOM stub — the same technique as
 * test_tts_settings.js. fetch() is stubbed to answer GET /api/settings and
 * the three /api/settings/llm-api-key verbs from mutable state. TTS is
 * disabled in the settings fixture so the capabilities path stays quiet —
 * this suite is about the key field, not the TTS section.
 *
 * NOTE: this file is intentionally NOT part of the pytest suite (which
 * must run with nothing but Python installed). Run it alongside:
 *     python3 -m pytest
 *     node tests/test_llm_api_key_ui.js
 */

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const STATIC_DIR = path.join(__dirname, "..", "static");
// Load order mirrors templates/index.html: utils, state, tts-params, settings.
const APP_SCRIPTS = ["utils.js", "state.js", "tts-params.js", "settings.js"];

/* ==========================================================================
    DOM / browser stubs (same shape as test_tts_settings.js)
    ========================================================================== */

function makeElement(tag) {
    const listeners = new Map(); // event type -> [listener, ...]
    const classSet = new Set();

    const el = {
        tagName: String(tag).toUpperCase(),
        id: "",
        type: "",
        value: "",
        checked: false,
        textContent: "",
        title: "",
        className: "",
        dataset: {},
        attributes: {},
        children: [],
        style: {},
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        // Test helper: fire the listeners registered for `type`.
        dispatch(type, event) {
            for (const fn of listeners.get(type) || []) fn(event);
        },
        appendChild(child) {
            el.children.push(child);
            return child;
        },
        setAttribute(name, value) {
            el.attributes[name] = String(value);
        },
        classList: {
            add: (c) => classSet.add(c),
            remove: (c) => classSet.delete(c),
            contains: (c) => classSet.has(c),
        },
    };

    Object.defineProperty(el, "innerHTML", {
        get: () => "",
        set: (v) => {
            if (v === "") el.children.length = 0;
        },
        enumerable: true,
    });

    return el;
}

/** Minimal fetch Response stand-in: the app only reads .ok and .json(). */
function jsonResponse(payload, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

/**
 * Build the sandbox for one test: fresh DOM elements and a fetch stub that
 * records every call (url, method, parsed JSON body, headers) and answers
 * the settings + llm-api-key endpoints from mutable `state`.
 */
function createHarness(initial = {}) {
    const elements = new Map();
    const elementById = (id) => {
        if (!elements.has(id)) elements.set(id, makeElement(id));
        return elements.get(id);
    };

    const documentStub = {
        getElementById: elementById,
        body: makeElement("body"),
        createElement: (tag) => makeElement(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
        querySelector: () => null,
        querySelectorAll: () => [],
    };

    const fetchStub = async (url, options = {}) => {
        const u = String(url);
        const method = (options && options.method) || "GET";
        let body;
        if (options && typeof options.body === "string") {
            try {
                body = JSON.parse(options.body);
            } catch {
                body = options.body;
            }
        }
        fetchStub.calls.push({ url: u, method, body, headers: (options && options.headers) || {} });

        const state = fetchStub.state;
        if (method === "GET" && u === "/api/settings") {
            return jsonResponse(state.settings);
        }
        if (u === "/api/settings/llm-api-key") {
            if (state.keyStatusThrow) throw new Error("ECONNREFUSED");
            if (method === "GET") {
                if (state.keyStatusFailStatus) {
                    return jsonResponse({ detail: "status unavailable" }, state.keyStatusFailStatus);
                }
                // The real endpoint answers {configured, source} — never the value.
                return jsonResponse(state.apiKeyStatus);
            }
            if (method === "PUT") {
                if (state.putKeyStatus) {
                    return jsonResponse({ detail: state.putKeyDetail || "rejected" }, state.putKeyStatus);
                }
                return jsonResponse({ configured: true, source: "file" });
            }
            if (method === "DELETE") {
                if (state.deleteKeyStatus) {
                    return jsonResponse({ detail: "cannot clear" }, state.deleteKeyStatus);
                }
                return jsonResponse({ configured: false, source: null });
            }
        }
        if (method === "PUT" && u === "/api/settings") {
            // Mirror the real endpoint: llm/tts/stt are full replacements,
            // general merges over the current values (partial update).
            if (body && typeof body === "object" && !Array.isArray(body)) {
                if (body.llm) state.settings.llm = body.llm;
                if (body.tts) state.settings.tts = body.tts;
                if (body.stt) state.settings.stt = body.stt;
                if (body.general) Object.assign(state.settings.general, body.general);
            }
            return jsonResponse(state.settings);
        }
        return jsonResponse({});
    };
    fetchStub.calls = [];
    fetchStub.state = {
        settings: (initial && initial.settings) || settingsFixture(),
        // GET /api/settings/llm-api-key answers this {configured, source} (or null).
        apiKeyStatus: (initial && "apiKeyStatus" in initial) ? initial.apiKeyStatus : { configured: false, source: null },
        keyStatusThrow: false,
        keyStatusFailStatus: 0,
        putKeyStatus: 0,
        putKeyDetail: "",
        deleteKeyStatus: 0,
    };

    const sandbox = {
        console,
        document: documentStub,
        fetch: fetchStub,
        requestAnimationFrame: () => 0,
        // Defined in app.js (not loaded here); submitSettings awaits both.
        checkTTSHealth: async () => {},
        checkSTTHealth: async () => {},
    };

    vm.createContext(sandbox);
    for (const file of APP_SCRIPTS) {
        const code = fs.readFileSync(path.join(STATIC_DIR, file), "utf8");
        vm.runInContext(code, sandbox, { filename: file });
    }

    return {
        sandbox,
        document: documentStub,
        elementById,
        fetchStub,
        /** Evaluate an expression inside the app context (reaches let/const globals). */
        get(expression) {
            return vm.runInContext(`(() => (${expression}))()`, sandbox);
        },
    };
}

/* ==========================================================================
    Fixtures & test helpers
    ========================================================================== */

/** Full GET /api/settings response shape (app/models.py SettingsResponse).
 *  TTS/STT disabled: this suite is about the key field; the capabilities
 *  path must stay quiet so a regression here cannot hide behind TTS noise. */
function settingsFixture(overrides = {}) {
    return {
        llm: { base_url: "http://llm.local:8080", model: "test-model", max_tokens: 1024, temperature: 0.8 },
        tts: { enabled: false, base_url: "", timeout: 120, streaming: true, parameters: {} },
        stt: { enabled: false, base_url: "", timeout: 30 },
        playback: { restart_full_sequence: false, resume_from_selection: false },
        general: {
            max_persona_replies: 1,
            persona_name_mentions: true,
            max_turns_for_context: 6,
            show_tool_calls: false,
            enable_persona_memories: true,
        },
        ...overrides,
    };
}

function keyCalls(h, method) {
    return h.fetchStub.calls.filter((c) => c.url === "/api/settings/llm-api-key" && c.method === method);
}

function putSettingsCall(h) {
    return h.fetchStub.calls.find((c) => c.method === "PUT" && c.url === "/api/settings");
}

/** Flush the microtask queue (async event handlers are fire-and-forget). */
function settle() {
    return new Promise((resolve) => setImmediate(resolve));
}

function statusText(h) {
    return h.elementById("sf-llm-api-key-status").textContent;
}

function clearHidden(h) {
    return h.elementById("sf-llm-api-key-clear").classList.contains("hidden");
}

/* ==========================================================================
    Render: the input is never pre-filled; status without the value
    ========================================================================== */

test("openSettings_fileKey_statusLoaded_inputNeverPrefilled_clearShown", async () => {
    const h = createHarness({ apiKeyStatus: { configured: true, source: "file" } });

    await h.sandbox.openSettings();

    // The status endpoint is hit exactly once, on open — and it is the
    // ONLY key-related request: the value itself is never fetched.
    assert.equal(keyCalls(h, "GET").length, 1, "open must load the key status exactly once");
    // A1: the password input renders EMPTY even though a file key exists.
    assert.equal(h.elementById("sf-llm-api-key").value, "", "input must never be pre-filled");
    assert.equal(
        statusText(h),
        "An API key is stored (value never shown).",
        "file-key status line",
    );
    assert.equal(clearHidden(h), false, "Clear must be offered for a file key");
});

test("renderLlmApiKeyStatus_noKey_statusLine_placeholderAndClearHidden", async () => {
    const h = createHarness({ apiKeyStatus: { configured: false, source: null } });

    await h.sandbox.openSettings();

    assert.equal(h.elementById("sf-llm-api-key").value, "");
    assert.equal(statusText(h), "No API key stored.");
    assert.equal(h.elementById("sf-llm-api-key").placeholder, "Optional");
    assert.equal(clearHidden(h), true, "no key => nothing to clear");
});

test("renderLlmApiKeyStatus_nullStatus_sameNoKeyRendering_dialogStillUsable", async () => {
    // A status-load failure (throw or non-ok) leaves llmApiKeyStatus null:
    // the field shows the no-key state and the settings remain usable.
    const h = createHarness({ apiKeyStatus: null });
    h.fetchStub.state.keyStatusThrow = true;

    await h.sandbox.openSettings();

    // The settings themselves loaded — the dialog is not blocked:
    assert.equal(h.elementById("sf-llm-base-url").value, "http://llm.local:8080");
    assert.equal(h.elementById("settings-overlay").classList.contains("hidden"), false);
    assert.equal(statusText(h), "No API key stored.");
    assert.equal(clearHidden(h), true);
});

test("renderLlmApiKeyStatus_envSource_visibleButNotManageable_clearHidden", async () => {
    // A6: the deployment env var owns the key — the status says so, and
    // the Clear button is hidden (the endpoint would refuse anyway).
    const h = createHarness({ apiKeyStatus: { configured: true, source: "env" } });

    await h.sandbox.openSettings();

    assert.equal(h.elementById("sf-llm-api-key").value, "");
    assert.match(statusText(h), /environment variable/);
    assert.match(statusText(h), /TALKWITHME_LLM_API_KEY/);
    assert.match(statusText(h), /precedence/);
    assert.match(h.elementById("sf-llm-api-key").placeholder, /env var takes precedence/);
    assert.equal(clearHidden(h), true, "an env-var key must not be clearable here");
});

test("renderLlmApiKeyStatus_statusCarryingAValueField_neverRendersIt", async () => {
    // The endpoint contract is {configured, source} — but if a future
    // regression leaked the value into the status payload, the renderer
    // must still not put it on screen (A1: value never shown).
    const h = createHarness({
        apiKeyStatus: { configured: true, source: "file", value: "sk-l…cret" },
    });

    await h.sandbox.openSettings();

    assert.ok(!statusText(h).includes("sk-***"), `status must not carry the value: ${statusText(h)}`);
    assert.equal(h.elementById("sf-llm-api-key").value, "");
    // The value must not leak into any request either.
    for (const call of h.fetchStub.calls) {
        assert.ok(!JSON.stringify(call.body ?? {}).includes("sk-***"), `value leaked into ${call.method} ${call.url}`);
    }
});

/* ==========================================================================
    Save path: PUT only for a non-blank trimmed value, never via settings
    ========================================================================== */

test("submitSettings_blankKeyInput_settingsSaved_noKeyRequest", async () => {
    const h = createHarness();
    await h.sandbox.openSettings();

    h.elementById("settings-form").dispatch("submit", { preventDefault() {} });
    await settle();

    assert.ok(putSettingsCall(h), "the settings save itself must still go out");
    assert.equal(keyCalls(h, "PUT").length, 0, "a blank field must not issue a key PUT");
    assert.equal(keyCalls(h, "DELETE").length, 0);
});

test("submitSettings_whitespaceOnlyKeyInput_noKeyRequest", async () => {
    const h = createHarness();
    await h.sandbox.openSettings();

    h.elementById("sf-llm-api-key").value = "   \t  ";
    h.elementById("settings-form").dispatch("submit", { preventDefault() {} });
    await settle();

    assert.ok(putSettingsCall(h));
    assert.equal(keyCalls(h, "PUT").length, 0, "whitespace-only is blank: no key PUT");
});

test("submitSettings_trimmedKey_sentViaOwnEndpoint_notViaSettingsPayload", async () => {
    const h = createHarness();
    await h.sandbox.openSettings();

    h.elementById("sf-llm-api-key").value = "  sk-***  ";
    h.elementById("settings-form").dispatch("submit", { preventDefault() {} });
    await settle();

    // The settings PUT went out WITHOUT the key anywhere in it — the key
    // cannot ride the settings payload into settings.yaml or the models.
    const settingsPut = putSettingsCall(h);
    assert.ok(settingsPut);
    assert.ok(
        !JSON.stringify(settingsPut.body).includes("sk-***"),
        "the key must never ride PUT /api/settings",
    );
    assert.equal(settingsPut.body.llm.api_key, undefined);

    // The key went out through its own endpoint, trimmed:
    const puts = keyCalls(h, "PUT");
    assert.equal(puts.length, 1, "exactly one key PUT");
    assert.deepEqual(puts[0].body, { api_key: "sk-***" });
    assert.equal(puts[0].headers["Content-Type"], "application/json");

    // Success reloads the status and closes the modal (input cleared):
    assert.equal(keyCalls(h, "GET").length, 2, "status must be reloaded after a key save");
    assert.equal(h.elementById("settings-overlay").classList.contains("hidden"), true);
    assert.equal(h.elementById("sf-llm-api-key").value, "", "close means cancel: typed key cleared");
});

test("submitSettings_keyRejected_settingsSaved_errorShown_modalStaysOpen", async () => {
    const h = createHarness();
    h.fetchStub.state.putKeyStatus = 422;
    h.fetchStub.state.putKeyDetail = "api_key must not contain newlines";
    await h.sandbox.openSettings();

    h.elementById("sf-llm-api-key").value = "bad\nkey";
    h.elementById("settings-form").dispatch("submit", { preventDefault() {} });
    await settle();

    // The settings save itself succeeded server-side...
    assert.ok(putSettingsCall(h));
    // ...but the rejection is reported in place, and the modal stays open
    // (return before closeSettings) so the user can fix the field:
    assert.equal(keyCalls(h, "PUT").length, 1);
    const err = h.elementById("settings-error");
    assert.equal(err.classList.contains("hidden"), false);
    assert.match(err.textContent, /API key was rejected/);
    assert.match(err.textContent, /must not contain newlines/);
    assert.equal(h.elementById("settings-overlay").classList.contains("hidden"), false);
});

/* ==========================================================================
    Clear button: immediate DELETE, status reload, error surface
    ========================================================================== */

test("clearButtonClick_fileKey_sendsDelete_reloadsStatus_clearsInput", async () => {
    const h = createHarness({ apiKeyStatus: { configured: true, source: "file" } });
    await h.sandbox.openSettings();
    assert.equal(clearHidden(h), false);

    // A typed key sitting in the field must not survive the clear:
    h.elementById("sf-llm-api-key").value = "half-typed";
    h.elementById("sf-llm-api-key-clear").dispatch("click", {});
    await settle();

    // DELETE is immediate — server state, not a form draft, so it does
    // not wait for Save:
    const dels = keyCalls(h, "DELETE");
    assert.equal(dels.length, 1, "clear must issue exactly one DELETE");
    // The status was reloaded (GET on open + GET after the clear):
    assert.equal(keyCalls(h, "GET").length, 2);
    assert.equal(h.elementById("sf-llm-api-key").value, "");
    // No settings save was dragged into it:
    assert.equal(putSettingsCall(h), undefined);
});

test("clearButtonClick_deleteFails_errorShown_dialogKept", async () => {
    const h = createHarness({ apiKeyStatus: { configured: true, source: "file" } });
    h.fetchStub.state.deleteKeyStatus = 500;
    await h.sandbox.openSettings();

    h.elementById("sf-llm-api-key-clear").dispatch("click", {});
    await settle();

    assert.equal(keyCalls(h, "DELETE").length, 1);
    const err = h.elementById("settings-error");
    assert.equal(err.classList.contains("hidden"), false);
    assert.match(err.textContent, /cannot clear|Failed to clear/i);
    // The dialog survives a failed clear:
    assert.equal(h.elementById("settings-overlay").classList.contains("hidden"), false);
});

test("clearButtonClick_fetchThrows_errorShown_noCrash", async () => {
    const h = createHarness({ apiKeyStatus: { configured: true, source: "file" } });
    await h.sandbox.openSettings();

    // Make the DELETE fetch itself throw (server down):
    h.fetchStub.state.keyStatusThrow = false;
    const origFetch = h.sandbox.fetch;
    h.sandbox.fetch = async (url, options = {}) => {
        if (String(url) === "/api/settings/llm-api-key" && ((options && options.method) || "GET") === "DELETE") {
            throw new Error("ECONNREFUSED");
        }
        return origFetch(url, options);
    };

    h.elementById("sf-llm-api-key-clear").dispatch("click", {});
    await settle();

    const err = h.elementById("settings-error");
    assert.equal(err.classList.contains("hidden"), false);
    assert.match(err.textContent, /Failed to clear API key/);
});

/* ==========================================================================
    Modal lifecycle
    ========================================================================== */

test("closeSettings_typedKey_clearedFromDom", async () => {
    const h = createHarness();
    await h.sandbox.openSettings();

    h.elementById("sf-llm-api-key").value = "sk-lea…ment";
    h.sandbox.closeSettings();

    assert.equal(
        h.elementById("sf-llm-api-key").value,
        "",
        "close means cancel: a typed key must not sit in the DOM",
    );
});