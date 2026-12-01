/**
 * utils.js — Pure utility functions shared across modules.
 */

/** Scroll the message panel to the bottom, deferred to next frame. */
function scrollToBottom() {
    requestAnimationFrame(() => {
        messagesEl.scrollTop = messagesEl.scrollHeight;
    });
}

/**
 * Extract a human-readable message from a FastAPI error response body.
 *
 * `detail` is a plain string for HTTPException, but a 422 validation
 * error returns an *array* of {loc, msg, type} objects — passing that
 * array to textContent renders as "[object Object]".
 *
 * @param {object} errBody - Parsed JSON error body (may be empty).
 * @param {number} status - HTTP status code, used for the fallback message.
 * @returns {string} Human-readable error message.
 */
function extractApiErrorMessage(errBody, status) {
    const detail = errBody ? errBody.detail : undefined;
    if (typeof detail === "string" && detail) return detail;
    if (Array.isArray(detail) && detail.length > 0) {
        return detail
            .map((e) => {
                // loc looks like ["body", "description"] or ["path", "name"] —
                // drop the transport-level segment and keep the field name.
                const field = Array.isArray(e.loc) ? e.loc.slice(1).join(".") : "";
                return e.msg ? (field ? `${field}: ${e.msg}` : e.msg) : "unknown error";
            })
            .join("; ");
    }
    return `Error ${status}`;
}

/**
 * Fill an avatar element with the persona's avatar image, falling back to
 * the persona's first initial on a colored bubble when no image is set.
 * Shared by the sidebar and the Persona Editor list so the two render
 * personas identically and can never drift apart.
 *
 * `avatar_image` on the summary/detail payloads is only a presence flag;
 * the file itself is served by the dedicated avatar endpoint. The flag can
 * be stale (file deleted behind our back), hence the onerror fallback to
 * the initial.
 *
 * Contract for callers that append anything else into the same bubble (the
 * sidebar's 🔇 mute badge does exactly this): this function owns at most ONE
 * child — its own image or its own initial — and never removes anything it did
 * not add. See replaceAvatarImageWithInitial() for why that is not something
 * to "simplify" back into a bulk wipe.
 *
 * @param {HTMLElement} avatarEl - Round bubble container (gets the persona's
 *        avatar_color as its background, for the initial fallback).
 * @param {object} persona - Persona with `name`, `avatar_color`, `avatar_image`.
 */
function renderPersonaAvatar(avatarEl, persona) {
    avatarEl.style.backgroundColor = persona.avatar_color;

    if (persona.avatar_image) {
        const img = document.createElement("img");
        img.src = `/api/personas/${encodeURIComponent(persona.name)}/avatar`;
        img.alt = persona.name;
        // Flag said yes, endpoint said no — degrade to the initial.
        img.onerror = () => replaceAvatarImageWithInitial(avatarEl, img, persona.name);
        avatarEl.appendChild(img);
    } else {
        avatarEl.textContent = persona.name.charAt(0).toUpperCase();
    }
}

/**
 * Degrade ONE broken avatar image to the initial bubble — and nothing else.
 *
 * The tempting one-liner here is a bulk delete:
 *
 *     avatarEl.innerHTML = "";        // wipes the whole bubble
 *     avatarEl.textContent = initial; // wipes it again, silently
 *
 * Both statements remove EVERY child of the bubble, including children this
 * module never added. The sidebar appends its 🔇 mute badge into the very same
 * `.persona-avatar` div immediately after renderPersonaAvatar() returns, and a
 * stale `avatar_image` flag only 404s *after* that append — so the bulk delete
 * removed the single element explaining why the persona is silent (issue #164
 * phase 2's entire point), leaving a mute persona quietly denying it was ever
 * muted.
 *
 * So: snapshot the children that are not ours, let `textContent` do the actual
 * swap (it drops the broken image and leaves the letter, with no markup to
 * hand-build), then hand every foreign child back in the order it was found.
 * The badge is absolutely positioned, so coming last is fine.
 *
 * @param {HTMLElement} avatarEl - The bubble this function filled earlier.
 * @param {HTMLElement} brokenImg - The image that failed to load: the only
 *        node this function is allowed to remove.
 * @param {string} personaName - Whose initial takes its place.
 */
function replaceAvatarImageWithInitial(avatarEl, brokenImg, personaName) {
    const foreignChildren = Array.from(avatarEl.children).filter((child) => child !== brokenImg);
    avatarEl.textContent = personaName.charAt(0).toUpperCase();
    foreignChildren.forEach((child) => avatarEl.appendChild(child));
}

/**
 * The avatar-size name actually usable, falling back to DEFAULT_AVATAR_SIZE.
 *
 * One whitelist for every consumer (the modal's form population, its save
 * payload, and applyAvatarSize below) — AVATAR_SIZES is a contract shared with
 * app/config.py, the modal's <select> and style.css, and a second hand-written
 * equality check against a size name somewhere else is how such contracts
 * rot (see tests/test_avatar_size.js, which cross-checks all four sites).
 *
 * @param {*} size - Anything from the server, settings.yaml or a <select>.
 * @returns {string} One of AVATAR_SIZES — never the argument unchanged.
 */
function normalizeAvatarSize(size) {
    return AVATAR_SIZES.includes(size) ? size : DEFAULT_AVATAR_SIZE;
}

/**
 * Set the chat-bubble avatar size, from the General settings modal.
 *
 * Presentation only, and deliberately not a rendering parameter: the size is
 * a CSS custom property keyed on `body[data-avatar-size]`, so nothing that
 * draws a bubble — live stream, persisted history, room switch — has to know
 * the setting exists. One attribute write repaints every avatar already on
 * screen and every one drawn later, which is why no bubble-creation code is
 * touched by this feature.
 *
 * An unknown or missing value falls back to DEFAULT_AVATAR_SIZE, the size the
 * UI had before the option existed: a stale client, a settings payload from an
 * older server, or a hand-edited typo must never produce an unstyled (or
 * zero-sized) avatar.
 *
 * @param {string} size - One of AVATAR_SIZES (anything else normalizes).
 * @returns {string} The size actually applied (already normalized), so the
 *          caller can keep the shared `avatarSize` global in step.
 */
function applyAvatarSize(size) {
    const normalized = normalizeAvatarSize(size);
    document.body.dataset.avatarSize = normalized;
    return normalized;
}

/**
 * Why this persona cannot speak on the engine currently connected — or null
 * when nothing blocks its voice.
 *
 * Two independent axes meet here, and this is the only place a UI may join
 * them: the persona owns its files (`has_reference_audio` /
 * `has_reference_transcript`, from GET /api/personas), while the connected
 * engine owns the rule about whether a transcript of those files is mandatory
 * (`ttsReferenceTextRequired`, from /api/tts/health). Nothing persona-shaped
 * consults the engine anywhere else — a persona directory outlives whichever
 * TTS server happens to be configured, and demanding a transcript the engine
 * would ignore is exactly what silenced a quarter of the tts-serve fleet
 * (issue #164).
 *
 * Returns the reason as a sentence (tooltip material) rather than a boolean,
 * so callers decide *whether* to mark a persona, never how to word it. A
 * missing clip is reported first: it is the half the user can act on, and the
 * badge is the same 🔇 either way.
 */
function personaVoiceBlock(persona, engineRequiresTranscript) {
    if (!persona.has_reference_audio) {
        return "no reference audio clip — upload a WAV in the Persona editor";
    }
    if (engineRequiresTranscript && !persona.has_reference_transcript) {
        return "the connected TTS engine requires a transcript of the reference "
            + "audio and this persona has none — add it in the Persona editor";
    }
    return null;
}

/**
 * Case-insensitive alphabetical comparator for personas (anything with a
 * `name` property). Pair with Array.prototype.sort, e.g.
 * `[...personas].sort(comparePersonasByName)`.
 *
 * `sensitivity: "base"` makes the comparison case-insensitive ("alice"
 * before "Bob"), matching how chat room names are sorted in chatrooms.js.
 */
function comparePersonasByName(a, b) {
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
}

/**
 * Generate a v4 UUID for a message ID.
 *
 * `crypto.randomUUID()` only exists in secure contexts (HTTPS, or the
 * browser's "localhost" exception) — it's `undefined` when the app is
 * reached over plain HTTP by IP or hostname (e.g. from another machine on
 * the LAN with `--host 0.0.0.0`). Falls back to `crypto.getRandomValues()`,
 * which carries no such restriction.
 */
function generateMessageId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Is this a message ID we may key a decision on?
 *
 * The ONE home for "an unknown ID identifies nothing" (issue #174). A message
 * ID goes missing a whole turn at a time — the `start` event either carries
 * `message_id` or it does not (an older backend, a stripped proxy) — so an
 * ID-less thing is never a lone oddity: every responder's row, queue item and
 * audio buffer in that turn is ID-less at once. Any per-site `===` or bare
 * truthiness test therefore answers for ALL of them, and that is exactly how
 * one persona's refused TTS voice came to delete the OTHER responders' queued
 * sentences while the note's own guard printed no explanation.
 *
 * Today this is `Boolean(messageId)`, and a function that only ever coerces to
 * a boolean looks like ceremony. It is not: it is where the rule lives, what
 * every keyed site asks instead of re-deriving it, and what the grep guard in
 * tests/test_tts_resilience.js measures — no bare truthiness test on a message
 * ID, and no raw `===` between two of them, anywhere in static/.
 */
function isKnownMessageId(messageId) {
    return Boolean(messageId);
}

/**
 * Copy text to the system clipboard, with a fallback for insecure origins.
 *
 * `navigator.clipboard` only exists in a secure context (HTTPS, or the
 * browser's "localhost" exception) — it is `undefined` when the app is
 * reached over plain HTTP by IP or hostname, exactly the LAN gotcha that
 * made `crypto.randomUUID()` unusable (see generateMessageId() above, and
 * the #145 "send button throws over http" fix). So: use the Clipboard API
 * when the browser offers it, otherwise fall back to a hidden textarea +
 * `document.execCommand("copy")`, which works in insecure contexts too.
 *
 * Resolves to a boolean instead of rejecting: the caller has no recovery
 * path other than telling the user, so it gets a yes/no it can paint from.
 *
 * @param {string} text - The text to put on the clipboard.
 * @returns {Promise<boolean>} true when the browser reports the copy landed.
 */
async function copyTextToClipboard(text) {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : null;
    if (clipboard && typeof clipboard.writeText === "function") {
        try {
            await clipboard.writeText(text);
            return true;
        } catch (err) {
            // Permission denied (or the browser simply refused the write) is
            // not fatal: the legacy path below frequently still succeeds.
            console.warn("Clipboard API write failed, trying legacy copy:", err);
        }
    }
    return legacyCopyToClipboard(text);
}

/**
 * execCommand("copy") fallback for browsers with no Clipboard API.
 *
 * The scratch textarea must be *off-screen*, not `display: none` / not
 * `hidden`: an element that is not rendered cannot be selected, and the
 * whole trick is a selection followed by a copy command.
 */
function legacyCopyToClipboard(text) {
    if (typeof document === "undefined" || typeof document.execCommand !== "function") {
        console.warn("This browser exposes no clipboard API; cannot copy text.");
        return false;
    }

    const scratch = document.createElement("textarea");
    scratch.value = text;
    scratch.setAttribute("readonly", "");   // avoids the mobile keyboard popping up
    scratch.style.position = "fixed";
    scratch.style.top = "-1000px";
    scratch.style.opacity = "0";
    document.body.appendChild(scratch);
    scratch.select();

    let copied = false;
    try {
        copied = document.execCommand("copy");
    } catch (err) {
        console.warn("Legacy clipboard copy failed:", err);
    }
    scratch.remove();
    return copied;
}

/**
 * Close a modal when its dark backdrop is clicked — but only when the
 * whole press happened on the backdrop.
 *
 * Why not the obvious `overlay.addEventListener("click", ...)` with an
 * `e.target === overlay` test: the browser fires `click` on the nearest
 * common ancestor of the mousedown target and the mouseup target. Press
 * a checkbox (or a colour picker, slider, button, file input) inside the
 * modal, drag left onto the backdrop, release — mousedown target: the
 * control, mouseup target: the overlay, so the common ancestor IS the
 * overlay, `e.target === overlay` looks exactly like a backdrop click,
 * and the modal vanishes mid-drag with the half-filled form inside it.
 * Text inputs dodge that synthesis because there the drag is a text
 * selection gesture and no click is generated at all — which is what made
 * the bug look like a browser gremlin: only the non-text controls
 * triggered it.
 *
 * So the decision is made from the press pair, never from the synthetic
 * click: close only when the pointer went DOWN and UP on the backdrop
 * itself. Presses that start inside the modal still bubble here (the
 * overlay is an ancestor of the modal box), which re-arms the flag on
 * every press — so a press released outside the window, where no mouseup
 * is delivered at all, can never leave a stale "close me" behind.
 *
 * And the press must be the MAIN (left) button: `mousedown`/`mouseup` fire
 * once per button, with `button` 0/1/2 = main/auxiliary/secondary, so a
 * button-blind press pair lets a middle-click (button 1 — plus the X11
 * primary-selection paste it carries) or a right-click (button 2 — which
 * also pops the native context menu over the page) eat the modal exactly
 * the way the drag did. Note that the old `click`-on-overlay handler was
 * immune to this: browsers never synthesise a `click` for a non-main
 * button. Keying on the press pair is what opened the hole, so the pair is
 * keyed by button too. The flag is still RE-DERIVED on every mousedown
 * (never assigned only inside a left-button branch), because a non-main
 * press must also disarm a stale flag left by an earlier press.
 *
 * @param {HTMLElement} overlay - The full-viewport .modal-overlay element.
 * @param {function} closeFn - Called when a genuine backdrop click completes.
 */
function installBackdropClose(overlay, closeFn) {
    const MAIN_BUTTON = 0;
    let pressStartedOnBackdrop = false;

    overlay.addEventListener("mousedown", (e) => {
        pressStartedOnBackdrop = e.button === MAIN_BUTTON && e.target === overlay;
    });

    overlay.addEventListener("mouseup", (e) => {
        // Same button gate on the release: a `mouseup` carries the button that
        // was released, so this refuses a close decided by e.g. a middle
        // button let go first while the left one is still held. It can only
        // ever suppress a close, never arm one.
        const clickCompletedOnBackdrop =
            pressStartedOnBackdrop && e.button === MAIN_BUTTON && e.target === overlay;
        pressStartedOnBackdrop = false;
        if (clickCompletedOnBackdrop) closeFn();
    });
}

/** Escape HTML special characters to prevent XSS in dynamically rendered text. */
function escapeHtml(str) {
    if (typeof str !== 'string') return str;

    return str.replace(/[&<>"']/g, match => {
        return {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        }[match];
    });
}
