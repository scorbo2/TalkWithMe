/**
 * test_avatar_size.js — the chat-bubble avatar size option (docs/
 * feature_avatar_size.md): applyAvatarSize()/normalizeAvatarSize() in
 * static/utils.js, the `gsf-avatar-size` <select> in templates/index.html,
 * the load/save wiring in static/gen-settings.js, and the
 * body[data-avatar-size] rules in static/style.css.
 *
 * Run with plain Node (Node 20+, no npm packages, no network):
 *
 *     node tests/test_avatar_size.js
 *
 * The feature is one symbolic name (see the scraped list below) travelling
 * through files that never see each other:
 *
 *   app/config.py            AVATAR_SIZES — the API contract (general.avatar_size)
 *   templates/index.html     the <select> the user actually chooses from
 *   static/state.js          AVATAR_SIZES — the frontend copy of the name list
 *   static/style.css         the pixels, keyed on body[data-avatar-size]
 *
 * (app/config.py is cross-checked against the <select> and against state.js by
 * TestAvatarSizeNameContract in tests/test_config.py: this suite is plain Node
 * and cannot import Python, so the API side of the list is dark from here.)
 *
 * So most of this suite is a CROSS-CHECK, not a behaviour test: a size the
 * user can pick but the stylesheet has no rule for renders at the default
 * size with no explanation, and a rule nobody can select is dead CSS. Both
 * are silent, both are invisible to a Python suite, and both are exactly what
 * a hand-maintained "six sizes" list grows into — which is why no size name is
 * ever written out by hand in this file: adding one means one <option>, one
 * CSS rule and the two AVATAR_SIZES lists, and this suite covers it either way.
 *
 * Invariants locked in:
 *   - "medium" maps to the pixels the UI shipped with BEFORE the option
 *     existed (64px / 1.5rem / 12px gap). It is the :root token default, so
 *     every existing settings.yaml — which has no avatar_size key at all —
 *     renders unchanged. Pinning those three numbers is pinning "medium means
 *     whatever it meant yesterday".
 *   - an unknown value (older server payload, hand-edited settings.yaml,
 *     hand-built request) normalizes to "medium"; it must never be written to
 *     the body attribute, and must never be echoed back into the save payload
 *     (that would launder the typo into settings.yaml).
 *   - the modal populates the select from GET /api/settings, saves it in the
 *     general section, and repaints immediately — no reload, and persisted
 *     history repaints too, because the stylesheet reads the body attribute
 *     rather than anything the bubble renderers know.
 *   - exactly one writer of body[data-avatar-size] (utils.js), and no module
 *     re-typing the name list as its own string comparisons.
 *
 * NOTE: this file is intentionally NOT part of the pytest suite (which must
 * run with nothing but Python installed). Run it alongside:
 *     python3 -m pytest
 *     node tests/test_avatar_size.js
 */

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const STATIC_DIR = path.join(ROOT, "static");
// Load order mirrors templates/index.html: utils, then state, then features.
const APP_SCRIPTS = ["utils.js", "state.js", "gen-settings.js"];

// The size the option was named after: the pre-existing, hard-coded look.
const HISTORICAL_MEDIUM_PX = "64px";
const HISTORICAL_MEDIUM_FONT = "1.5rem";
const HISTORICAL_MEDIUM_GAP = "12px";

/* ==========================================================================
    File text (the cross-file contract is read off disk, never restated here)
    ========================================================================== */

const styleCss = fs.readFileSync(path.join(STATIC_DIR, "style.css"), "utf8");
const indexHtml = fs.readFileSync(path.join(ROOT, "templates", "index.html"), "utf8");

/**
 * The size names the user can actually choose, scraped from the modal's
 * <select> in templates/index.html. Derived from the template on purpose: a
 * hand-written list here would agree with itself forever, which is the
 * "six modals outlived a seventh" failure mode.
 */
function avatarSizeOptionsFromTemplate() {
    const select = indexHtml.match(
        /<select id="gsf-avatar-size">([\s\S]*?)<\/select>/,
    );
    assert.ok(
        select,
        "templates/index.html must contain <select id=\"gsf-avatar-size\"> — " +
        "the General settings modal has lost its Avatar Size field",
    );
    const names = [...select[1].matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(
        names.length > 0,
        "the Avatar Size <select> has no <option value=...> — the scraper " +
        "would report an empty contract and every loop below would be " +
        "vacuously green",
    );
    return names;
}

/** CSS declarations of one selector block, e.g. the `:root` token defaults. */
function cssBlockBody(selectorText) {
    const block = styleCss.match(new RegExp(`${selectorText}\\s*\\{([^}]*)\\}`));
    return block ? block[1] : null;
}

/** The sizes the stylesheet has an explicit rule for. */
function cssAvatarSizeNames() {
    return [...styleCss.matchAll(/body\[data-avatar-size="([^"]+)"\]/g)]
        .map((m) => m[1]);
}

/** Read a custom property's value from a block body ("--x: 64px;" -> "64px"). */
function cssToken(blockBody, token) {
    const m = blockBody.match(new RegExp(`${token}:\\s*([^;]+);`));
    return m ? m[1].trim() : null;
}

/* ==========================================================================
    DOM / browser stubs (the same minimal HTML-element stand-in the other
    frontend suites use: enough for classList, children, dataset, listeners)
    ========================================================================== */

function makeFakeElement(id) {
    const listeners = new Map();
    const classSet = new Set();
    let innerHtml = "";

    const el = {
        id,
        checked: false,
        textContent: "",
        title: "",
        value: "",
        files: [],
        style: {},
        dataset: {},
        children: [],
        className: "",
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        focus() {},
        appendChild(child) {
            el.children.push(child);
            return child;
        },
        // Test helper: drive a real listener the module registered.
        dispatch(type, event) {
            for (const fn of listeners.get(type) || []) fn(event);
        },
    };

    Object.defineProperty(el, "innerHTML", {
        get: () => innerHtml,
        set: (v) => {
            innerHtml = v;
            if (v === "") el.children.length = 0; // real DOM clears children
        },
        enumerable: true,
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
 * @param {object} general - the `general` section /api/settings answers with.
 */
function createHarness({ general } = {}) {
    const elements = new Map();
    const elementById = (id) => {
        if (!elements.has(id)) elements.set(id, makeFakeElement(id));
        return elements.get(id);
    };

    const body = makeFakeElement("body");
    const documentStub = {
        body,
        getElementById: elementById,
        createElement: (tag) => {
            const el = makeFakeElement(`created-${tag}`);
            el.tagName = tag;
            return el;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
    };

    const settingsPayload = {
        llm: { base_url: "http://llm.local:8080", model: "test-model",
               max_tokens: 1024, temperature: 0.8 },
        tts: { enabled: false, base_url: null, timeout: 60, streaming: false, parameters: {} },
        stt: { enabled: false, base_url: null, timeout: 30 },
        general: general ?? {
            persona_name_mentions: true,
            max_persona_replies: 1,
            max_turns_for_context: 6,
            show_tool_calls: true,
            enable_persona_memories: true,
            global_system_prompt: "",
            avatar_size: "medium",
        },
    };

    const fetchStub = async (url, options = {}) => {
        const call = {
            url: String(url),
            method: (options && options.method) || "GET",
            body: options && options.body,
        };
        fetchStub.calls.push(call);
        // A settings save echoes the saved section back, the way the real
        // PUT /api/settings does.
        if (call.method === "PUT") {
            const sent = JSON.parse(call.body);
            return { ok: true, status: 200, json: async () => ({ ...settingsPayload, ...sent }) };
        }
        return { ok: true, status: 200, json: async () => settingsPayload };
    };
    fetchStub.calls = [];

    const sandbox = {
        console,
        document: documentStub,
        fetch: fetchStub,
        requestAnimationFrame: () => 0,
    };

    vm.createContext(sandbox);
    for (const file of APP_SCRIPTS) {
        vm.runInContext(fs.readFileSync(path.join(STATIC_DIR, file), "utf8"), sandbox, {
            filename: file,
        });
    }

    return {
        sandbox,
        body,
        elementById,
        fetchStub,
        get(expression) {
            return vm.runInContext(`(() => (${expression}))()`, sandbox);
        },
        /** Open the modal and let its load fetch settle. */
        async openModal() {
            await vm.runInContext("openGenSettings()", sandbox);
        },
        /** Submit the modal through its real form listener. */
        async submit() {
            await vm.runInContext(
                'submitGenSettings({ preventDefault() {} })',
                sandbox,
            );
        },
        setSelect(value) {
            elementById("gsf-avatar-size").value = value;
        },
        selectValue() {
            return elementById("gsf-avatar-size").value;
        },
        /** The general section of the last PUT /api/settings, or null. */
        savedGeneral() {
            const put = fetchStub.calls.filter((c) => c.method === "PUT").pop();
            return put ? JSON.parse(put.body).general : null;
        },
    };
}

/* ==========================================================================
    The helper itself (utils.js)
    ========================================================================== */

// Scraped, not typed: a size added to the modal has to be exercised here
// without anyone remembering to widen a hard-coded list in this file as well.
for (const size of avatarSizeOptionsFromTemplate()) {
    test(`applyAvatarSize_withKnownName_${size}_setsTheBodyAttributeAndReturnsIt`, () => {
        const h = createHarness();

        const applied = h.get(`applyAvatarSize(${JSON.stringify(size)})`);

        // THEN the attribute the stylesheet reads is the size we asked for...
        assert.equal(h.body.dataset.avatarSize, size);
        // ...and the return value lets the caller keep the shared global in
        // step without re-deriving the whitelist.
        assert.equal(applied, size);
    });
}

test("applyAvatarSize_withUnknownOrMissingValue_fallsBackToMediumWithoutTouchingOtherSizes", () => {
    const h = createHarness();

    for (const junk of ["huge", "Medium", "BIG", "", "  ", null, undefined, 0, ["large"], {}]) {
        // GIVEN a previously applied size,
        h.get('applyAvatarSize("small")');
        const before = h.body.dataset.avatarSize;
        assert.equal(before, "small");

        // WHEN a value the stylesheet has no rule for arrives,
        const literal = junk === undefined ? "undefined" : JSON.stringify(junk);
        const applied = h.get(`applyAvatarSize(${literal})`);

        // THEN the body attribute holds the historical size, never the junk
        // (an unstyled attribute would leave the avatar unsized).
        assert.equal(h.body.dataset.avatarSize, "medium", `for input ${literal}`);
        assert.equal(applied, "medium");
    }
});

test("normalizeAvatarSize_agreesWithTheConfiguredSizeList_notALocalCopy", () => {
    const h = createHarness();

    // The whitelist in state.js and the names in app/config.py are one fact;
    // the pytest suite cannot see the JS copy, so check it against the
    // template here (the user-facing source of truth).
    // NOTE the Array.from(): the sandbox's arrays come from another realm, so
    // a strict deep-equal on the objects themselves compares prototypes.
    assert.deepEqual(Array.from(h.get("AVATAR_SIZES")), avatarSizeOptionsFromTemplate());
    assert.equal(h.get("DEFAULT_AVATAR_SIZE"), "medium");
    assert.equal(h.get("avatarSize"), "medium", "state.js default must be medium");
});

/* ==========================================================================
    The three-file contract: template <-> state.js <-> style.css
    ========================================================================== */

test("everySelectableAvatarSize_hasAStyleSheetRuleOrIsTheRootDefault", () => {
    const ruled = new Set(cssAvatarSizeNames());

    for (const size of avatarSizeOptionsFromTemplate()) {
        // "medium" needs no rule of its own (it is the :root default, asserted
        // below); every other name the user can pick must have one, or the
        // select is offering a size that silently renders as medium.
        assert.ok(
            ruled.has(size) || size === "medium",
            `static/style.css has no body[data-avatar-size="${size}"] rule: ` +
            `the modal offers "${size}" but the avatar would render at the default size`,
        );
    }
});

test("everyStyleSheetAvatarSizeRule_isSelectableInTheModal", () => {
    const selectable = new Set(avatarSizeOptionsFromTemplate());

    for (const size of cssAvatarSizeNames()) {
        assert.ok(
            selectable.has(size),
            `static/style.css defines body[data-avatar-size="${size}"] but the ` +
            `modal's <select> cannot produce it — dead CSS, and the reverse ` +
            `drift (an unselectable name) is how the two files diverge`,
        );
    }
});

test("medium_inTheRootDefaults_isTheSizeTheUiShippedWithBeforeTheOptionExisted", () => {
    const root = cssBlockBody(":root");
    assert.ok(root, "static/style.css must keep its :root token block");

    // Every install predates the setting, so its settings.yaml has no
    // avatar_size key at all: the root default IS "medium", and it must be
    // the historical pixels, or the change silently restyles everyone.
    assert.equal(cssToken(root, "--bubble-avatar-size"), HISTORICAL_MEDIUM_PX);
    assert.equal(cssToken(root, "--bubble-avatar-font"), HISTORICAL_MEDIUM_FONT);
    assert.equal(cssToken(root, "--bubble-avatar-gap"), HISTORICAL_MEDIUM_GAP);
});

test("bubbleAvatarRules_readTheSizeTokens_noHardCodedPixelsLeft", () => {
    const rule = cssBlockBody(String.raw`\.bubble-avatar`);
    assert.ok(rule, "static/style.css must keep a .bubble-avatar rule");

    // If the size ever stops being a token, the modal silently stops working
    // and no JS test can notice — so forbid the pixels in the rule itself.
    assert.match(rule, /width:\s*var\(--bubble-avatar-size\)/);
    assert.match(rule, /height:\s*var\(--bubble-avatar-size\)/);
    assert.match(rule, /font-size:\s*var\(--bubble-avatar-font\)/);
    assert.doesNotMatch(rule, /width:\s*\d/);
    assert.doesNotMatch(rule, /height:\s*\d/);
    assert.doesNotMatch(rule, /font-size:\s*\d/);

    // The avatar gap on assistant rows scales with the avatar it sits beside.
    const rowRule = cssBlockBody(String.raw`\.message-row\.assistant`);
    assert.ok(rowRule, "static/style.css must keep a .message-row.assistant rule");
    assert.match(rowRule, /gap:\s*var\(--bubble-avatar-gap\)/);
});

test("theAvatarSizeOptions_formAnAscendingPixelLadder_inTheOrderTheModalShowsThem", () => {
    // The <select> reads as a ladder: the later choice is the bigger disc. A
    // fifth name added at the wrong px — or wedged between the wrong
    // neighbours — passes every other check in this file (it has a rule, it is
    // selectable, it is not a copy of medium) and still offers an "X-Large"
    // smaller than "Large".
    const pixelSizeOf = (size) =>
        size === "medium"
            ? HISTORICAL_MEDIUM_PX // the :root default, by design no rule of its own
            : cssToken(cssBlockBody(String.raw`body\[data-avatar-size="${size}"\]`) ?? "",
                "--bubble-avatar-size");

    const ladder = avatarSizeOptionsFromTemplate().map((size) => {
        const px = pixelSizeOf(size);
        assert.ok(px, `static/style.css declares no --bubble-avatar-size for "${size}"`);
        assert.match(px, /^\d+px$/, `body[data-avatar-size="${size}"] must size in px`);
        return { size, px: Number(px.replace("px", "")) };
    });

    for (let i = 1; i < ladder.length; i++) {
        assert.ok(
            ladder[i].px > ladder[i - 1].px,
            "the modal offers " +
            ladder.map((l) => `${l.size}(${l.px}px)`).join(" -> ") +
            `: "${ladder[i].size}" must be strictly bigger than "${ladder[i - 1].size}"`,
        );
    }
});

test("theAlternativesActuallyChangeTheAvatarSize_noCopyPasteOfMedium", () => {
    const seen = new Map();
    for (const size of cssAvatarSizeNames()) {
        const block = cssBlockBody(String.raw`body\[data-avatar-size="${size}"\]`);
        seen.set(size, cssToken(block, "--bubble-avatar-size"));
    }

    const sizes = [...seen.values()];
    assert.equal(
        new Set(sizes).size,
        sizes.length,
        `every data-avatar-size rule must declare a DIFFERENT size, got ${[...seen]}`,
    );
    for (const [name, px] of seen) {
        assert.match(px, /^\d+px$/, `body[data-avatar-size="${name}"] must size in px`);
        assert.notEqual(px, HISTORICAL_MEDIUM_PX, `"${name}" must not equal medium's size`);
    }
});

/* ==========================================================================
    The modal wiring (gen-settings.js): load -> select -> save -> repaint
    ========================================================================== */

test("openGenSettings_seedsTheSelectFromTheSavedAvatarSize", async () => {
    const h = createHarness({ general: { avatar_size: "large" } });

    await h.openModal();

    assert.equal(h.selectValue(), "large");
});

test("openGenSettings_onAnUnknownSavedSize_showsMediumInsteadOfABlankSelect", async () => {
    // An older server (no avatar_size in the response) or a value the
    // stylesheet has no rule for: a blank <select> would read as "nothing
    // chosen" and the next save would store a value nobody can render.
    for (const saved of [undefined, "huge", null]) {
        const h = createHarness({ general: { avatar_size: saved } });

        await h.openModal();

        assert.equal(h.selectValue(), "medium", `for saved value ${JSON.stringify(saved)}`);
    }
});

test("submitGenSettings_sendsTheChosenSizeInTheGeneralSectionAndRepaintsImmediately", async () => {
    const h = createHarness();

    await h.openModal();
    h.setSelect("large");
    await h.submit();

    const general = h.savedGeneral();
    assert.ok(general, "the modal must PUT /api/settings");
    assert.equal(general.avatar_size, "large");

    // THEN the running page resizes at once — no reload, and the shared
    // global stays in step for the next dialog.
    assert.equal(h.body.dataset.avatarSize, "large");
    assert.equal(h.get("avatarSize"), "large");
});

test("submitGenSettings_onATamperedSelectValue_sendsMediumNotTheGarbage", async () => {
    // Hand-built request or a stale page whose select offers a name this
    // server has no rule for: the typo must never be laundered back into
    // settings.yaml by the very dialog that shows it.
    const h = createHarness();

    await h.openModal();
    h.setSelect("ginormous");
    await h.submit();

    assert.equal(h.savedGeneral().avatar_size, "medium");
});

test("submitGenSettings_keepsSendingEveryOtherGeneralField", async () => {
    // The general section is a partial update, but this dialog sends the whole
    // of it; a new field must not be dropped just because it is display-only.
    const h = createHarness();

    // GIVEN the modal open with everything at its loaded values,
    await h.openModal();

    // WHEN the form is submitted,
    await h.submit();

    // THEN every field the modal renders is in the payload: the server's
    // partial-update merge keeps whatever it was NOT sent, so a field this
    // dialog forgets looks like an unchangeable setting.
    const general = h.savedGeneral();
    for (const field of [
        "persona_name_mentions",
        "max_persona_replies",
        "max_turns_for_context",
        "show_tool_calls",
        "enable_persona_memories",
        "global_system_prompt",
        "avatar_size",
    ]) {
        assert.ok(
            field in general,
            `the modal stopped sending general.${field} — the server ` +
            `would keep the old value and the field would look unchangeable`,
        );
    }
});

/* ==========================================================================
    Shape guards
    ========================================================================== */

test("onlyUtilsJsWritesTheAvatarSizeBodyAttribute", () => {
    // One writer, one reader (the stylesheet). A second site setting the
    // attribute by hand is a second whitelist to drift.
    for (const file of fs.readdirSync(STATIC_DIR).filter((f) => f.endsWith(".js"))) {
        const source = fs.readFileSync(path.join(STATIC_DIR, file), "utf8");
        const writes = [...source.matchAll(/body\.dataset\.avatarSize\s*=/g)];
        if (file === "utils.js") {
            assert.equal(writes.length, 1, "utils.js should have exactly one writer");
        } else {
            assert.equal(
                writes.length, 0,
                `${file} writes body.dataset.avatarSize directly — call applyAvatarSize()`,
            );
        }
    }
});

test("noStaticScriptReTypesTheAvatarSizeNamesAsItsOwnComparison", () => {
    // A size decision must go through normalizeAvatarSize/applyAvatarSize,
    // not an ad-hoc `=== "large"` — otherwise adding a size means hunting for
    // string comparisons across the whole frontend.
    // The alternation is the SCRAPED name list, so the newest size ("x-large")
    // is guarded the moment it becomes selectable; a hand-typed list here would
    // quietly stop guarding whatever it forgot to mention.
    const nameAlternation = avatarSizeOptionsFromTemplate()
        .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("|");
    const adHocComparison = new RegExp(`[=!]==\\s*["'](${nameAlternation})["']`, "g");

    for (const file of fs.readdirSync(STATIC_DIR).filter((f) => f.endsWith(".js"))) {
        const source = fs.readFileSync(path.join(STATIC_DIR, file), "utf8");
        const adHoc = [...source.matchAll(adHocComparison)];
        assert.equal(
            adHoc.length, 0,
            `${file} compares against a raw avatar-size string`,
        );
    }
});

test("everyGeneralSettingsResyncSite_alsoReAppliesTheAvatarSize", () => {
    // app.js (boot) and settings.js (after a Servers-dialog save) both copy
    // the server's `general` section into the shared globals. The size is part
    // of that section: a site that syncs maxTurnsForContext but not the size
    // leaves the page rendering one thing and the settings saying another.
    for (const file of ["app.js", "settings.js"]) {
        const source = fs.readFileSync(path.join(STATIC_DIR, file), "utf8");
        const resyncSites = [...source.matchAll(/maxTurnsForContext\s*=/g)];
        assert.ok(
            resyncSites.length > 0,
            `${file} no longer syncs the general globals — this guard has ` +
            `nothing to check and would be vacuously green`,
        );
        assert.ok(
            source.includes("applyAvatarSize("),
            `${file} syncs the general settings but never re-applies the ` +
            `avatar size — the saved value would only take effect on reload`,
        );
    }
});

test("noBubbleRendererSizesTheAvatarInJsInsteadOfCss", () => {
    // The renderers must stay size-blind: that is what makes the setting
    // repaint persisted history as well as live bubbles. (Sizing an unrelated
    // element from JS — the auto-growing input box — is fine and not what
    // this guard is about.)
    for (const file of ["chat.js", "persona.js", "chatrooms.js", "persistence.js"]) {
        const source = fs.readFileSync(path.join(STATIC_DIR, file), "utf8");
        assert.doesNotMatch(
            source,
            /[Aa]vatar[A-Za-z]*\s*\.style\.(width|height)\s*=/,
            `${file} sizes an avatar element from JS — the bubble avatar must ` +
            `stay a CSS token, or the modal's size option stops applying here`,
        );
    }
});
