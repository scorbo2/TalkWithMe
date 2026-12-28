/**
 * app.js — TalkWithMe frontend orchestrator.
 *
 * This file is intentionally slim. It coordinates initialization across
 * feature modules (state, chat, tts, stt, persona, chatrooms, settings, theme).
 *
 * Cross-cutting concerns that multiple modules depend on live here:
 *  - loadPersonas() — fetched by persona.js after CRUD, triggers loadChatRooms()
 *  - Health checks — called by init() and settings.js after save
 *  - Event listener setup — wires up topbar buttons shared across modules
 */

/* ==========================================================================
   Initialization
   ========================================================================== */

async function init() {
    initTheme();
    await loadPersonas(); // Also loads chat rooms internally
    await checkTTSHealth();
    await checkSTTHealth();
    await loadGeneralSettings();
    setupEventListeners();
    setupChatRoomEventListeners();

    // Load persisted history for the current room
    const history = await loadPersistedHistory(currentChatRoom);
    renderPersistedHistory(history.messages, currentChatRoom);
}

/**
 * Fetch general settings from the server. Gates the persona-name-mention
 * detection feature, applies the chat-bubble avatar size, and applies the
 * cancel-on-stop TTS option (docs/feature_cancel_tts_on_stop.md).
 */
async function loadGeneralSettings() {
    try {
        const resp = await fetch("/api/settings");
        if (!resp.ok) return;
        const data = await resp.json();
        if (data.general != null) {
            personaNameMentionsEnabled = data.general.persona_name_mentions;
            maxPersonaReplies = data.general.max_persona_replies ?? 1;
            maxTurnsForContext = data.general.max_turns_for_context ?? 6;
            // Must run before the first history render below — the attribute
            // is what the stylesheet sizes avatars from, and setting it later
            // would flash the default size first.
            avatarSize = applyAvatarSize(data.general.avatar_size);
        }
        if (data.tts != null) {
            // Cancel-on-stop runtime flag (docs/feature_cancel_tts_on_stop.md).
            // Page-load application of the saved setting; the settings
            // dialog's save path re-applies it from what it just saved.
            // Default false (strict === true) keeps the pre-feature
            // mute-only stop when the field is absent or falsy.
            ttsCancelOnStop = data.tts.cancel_generation_on_stop === true;
        }
        if (data.playback != null) {
            // Playback transport settings (docs/spec-play-playback-comprehensive.md).
            // Page-load application of the saved settings; the General
            // dialog's save path re-applies them from what it just saved.
            // Default false (strict === true) keeps the pre-feature
            // single-item replay when the field is absent or falsy.
            playbackRestartFullSequence = data.playback.restart_full_sequence === true;
            playbackResumeFromSelection = data.playback.resume_from_selection === true;
        }
    } catch (err) {
        console.warn("Failed to load general settings, using defaults:", err);
    }
}

/**
 * Load personas from server, then refresh chat rooms so persona lists
 * in each room are up to date (handles rename/delete cascades).
 * Called by init() on startup and by persona.js after CRUD operations.
 */
async function loadPersonas() {
    try {
        const resp = await fetch("/api/personas");
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        // Keep the shared global sorted: consumers like applyChatRoomFilter()
        // auto-select `filtered[0]`, which should match the first rendered
        // (alphabetical) card in the sidebar.
        const list = await resp.json();
        personas = list.sort(comparePersonasByName);
        await loadChatRooms();
    } catch (err) {
        console.error("Failed to load personas:", err);
    }
}

/* ==========================================================================
   Health checks
   ========================================================================== */

async function checkTTSHealth() {
    try {
        const resp = await fetch("/api/tts/health");
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        ttsAvailable = data.available;
        ttsStreaming = data.streaming || false;
        ttsEnabled = data.available; // Default on if server is available
        ttsServerType = data.server_type || "";
        // "not required" and "not known" share one value; both mean the
        // sidebar has no engine-side reason to distrust a persona's voice.
        ttsReferenceTextRequired = !!data.reference_text_required;
        updateTTSToggleUI();
    } catch (err) {
        console.warn("TTS health check failed:", err);
        ttsAvailable = false;
        ttsStreaming = false;
        ttsEnabled = false;
        ttsServerType = "";
        ttsReferenceTextRequired = false;
        updateTTSToggleUI();
    }
    // init() renders the persona sidebar before this check resolves, so the
    // mute badges were drawn without knowing what the connected engine demands.
    // A no-op until both modules are up (they load as classic scripts, so in
    // the browser they always are — the guard is for the Node test harnesses
    // that load a subset of static/).
    if (typeof refreshPersonaSidebar === "function") refreshPersonaSidebar();
}

async function checkSTTHealth() {
    try {
        const resp = await fetch("/api/stt/health");
        const data = await resp.json();
        sttAvailable = data.available;
        updateMicButtonUI();
    } catch (err) {
        console.warn("STT health check failed:", err);
        sttAvailable = false;
        updateMicButtonUI();
    }
}

/* ==========================================================================
   Top-level event listeners (shared UI controls)
   ========================================================================== */

function setupEventListeners() {
    sendBtn.addEventListener("click", sendMessage);
    inputEl.addEventListener("keydown", (e) => {
        // Enter sends; Shift+Enter for newline
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    });

    // Auto-resize textarea
    inputEl.addEventListener("input", () => {
        inputEl.style.height = "auto";
        inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + "px";
    });

    newChatBtn.addEventListener("click", newChat);
    stopAudioBtn.addEventListener("click", stopAudioPlayback);
    // Transport buttons (spec R2-R4): refs live in state.js next to the
    // stop button's; null-guarded because updateTransportButtonUI() treats
    // them as optional until the markup exists.
    if (typeof pausePlayBtn !== "undefined" && pausePlayBtn) {
        pausePlayBtn.addEventListener("click", togglePausePlayback);
    }
    if (typeof skipBackBtn !== "undefined" && skipBackBtn) {
        skipBackBtn.addEventListener("click", skipBack);
    }
    if (typeof skipForwardBtn !== "undefined" && skipForwardBtn) {
        skipForwardBtn.addEventListener("click", skipForward);
    }
    ttsToggleBtn.addEventListener("click", toggleTTS);
    micBtn.addEventListener("click", toggleMicrophone);
    themeSelectEl.addEventListener("change", () => {
        applyTheme(themeSelectEl.value, true);
    });

    document.addEventListener("keydown", (e) => {
        if (e.ctrlKey && e.code === "Space" && !micBtn.disabled) {
            e.preventDefault();
            toggleMicrophone();
        }
    });
}

/* ==========================================================================
   Session management
   ========================================================================== */

async function newChat() {
    try {
        // POST /api/session/new clears both the in-memory session AND
        // the persisted files for the current room.
        await fetch("/api/session/new", { method: "POST" });
        // Context switch (docs/spec-play-playback-comprehensive.md): the
        // display below is wiped, so the transport state and the
        // live-button ledger go with it. Sources/queues untouched —
        // newChat never stopped audio.
        resetPlaybackTransport();
        messagesEl.innerHTML = "";
        showEmptyState();
    } catch (err) {
        console.error("Failed to reset session:", err);
    }
}

/* ==========================================================================
   Boot
   ========================================================================== */

init();
