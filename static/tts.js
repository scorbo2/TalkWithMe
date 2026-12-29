/**
 * tts.js — Text-to-Speech: toggle, audio queues, streaming, playback.
 *
 * Supports two modes:
 *  - Non-streaming: enqueue full text after LLM finishes responding.
 *  - Streaming: split response into sentences, fetch and play in a pipeline.
 *
 * Audio persistence: each TTS item is stamped with its message ID at
 * enqueue time (the ID is issued by the server in the "start" event), so
 * audio is always associated with the correct message regardless of when
 * the fetch resolves — no shared-state lookup at resolution time.
 */

/* ==========================================================================
   Toggle UI
   ========================================================================== */

function updateTTSToggleUI() {
    if (ttsEnabled) {
        ttsIcon.textContent = "\u{1F50A}";  // 🔊
        ttsIcon.classList.remove("muted");
    } else {
        ttsIcon.textContent = "\u{1F507}";  // 🔇
        ttsIcon.classList.add("muted");
    }
}

function toggleTTS() {
    if (!ttsAvailable) return;
    ttsEnabled = !ttsEnabled;
    updateTTSToggleUI();
}

/* ==========================================================================
    Stop button (temporary "mute" — see docs/feature_stop_button.md)
    ========================================================================== */

/**
 * Sync the stop button with reality: enabled while any audio source is
 * producing sound, disabled otherwise. Called on every source start and
 * end (from playAudioSource) so the button never lags a frame behind
 * the audio.
 */
function updateStopButtonUI() {
    stopAudioBtn.disabled = activeAudioSources.size === 0;
}

/**
 * Stop button click: halt every source currently producing sound and
 * engage the mute. Muted audio is still fetched and persisted, and still
 * gets its replay button — it just never plays, until the next user
 * prompt or a manual replay click clears audioPlaybackStopped.
 *
 * The button is disabled immediately (per the spec), not when the async
 * onended callbacks finish draining the source set.
 */
function stopAudioPlayback() {
    if (audioPlaybackStopped) return;
    audioPlaybackStopped = true;
    stopAllAudioSources();
    stopAudioBtn.disabled = true;
    // Cancel-on-stop (docs/feature_cancel_tts_on_stop.md): with the option
    // ON, stop ALSO cancels the current response's TTS work. The mute above
    // stays engaged, so the next user prompt or replay click lifts both as
    // usual — the cancellation is not sticky. With the option OFF this is
    // the pre-feature mute-only stop, byte for byte.
    if (ttsCancelOnStop) cancelTtsGenerationForCurrentReply();
    // R2 binding (docs/spec-play-playback-comprehensive.md): Stop
    // additionally clears the paused state — after Stop, nothing is
    // paused and a later replay starts fresh. The sources were stopped
    // ABOVE, before the frozen clock was lifted, so this is never
    // "resume then stops": the resume finds a stopped set and plays
    // nothing. Idle transports (the pre-feature case) are a no-op.
    clearPlaybackTransport();
}

/**
 * Cancel-on-stop (docs/feature_cancel_tts_on_stop.md): tear down every TTS
 * task belonging to the response that was just stopped.
 *
 * Three layers, matching the setting's promise:
 *  - Queued sentences of the stopped message are dropped from all three
 *    pipeline queues, so they never reach /api/tts. Sentences that arrive
 *    AFTER this returns are handled by the enqueue gate in
 *    enqueueTTS()/enqueueStreamingTTS() — the LLM stream keeps running,
 *    cancelling it is out of scope (docs/feature_cancel_tts_on_stop.md
 *    "Findings").
 *  - In-flight /api/tts fetches of the stopped message are aborted through
 *    their AbortControllers: the browser stops waiting, and the server sees
 *    the connection drop (the backend half lives in
 *    app/routers/tts.py::tts_proxy, which cancels the synthesis it was
 *    mid-way through when a client disconnects).
 *  - Decoded buffers of the stopped message waiting for playback are
 *    discarded: audio that fully arrived before the cancel is already
 *    persisted (its replay button stays), and a cancelled response must not
 *    resume playback later when an UNRELATED replay click lifts the mute.
 *
 * Scope is the CURRENT response only, by the same belongsToMessage rule the
 * voice-verdict path uses: other responders' queued sentences and in-flight
 * fetches keep running (the cancel says nothing about them), and a message
 * the server never identified (no message_id on "start") is nobody's to
 * cancel — issue #174's rule again.
 */
function cancelTtsGenerationForCurrentReply() {
    const messageId = currentAssistantMessageId;
    if (isKnownMessageId(messageId)) {
        for (const queue of [audioQueue, ttsRequestQueue, audioBufferQueue]) {
            for (let i = queue.length - 1; i >= 0; i -= 1) {
                if (belongsToMessage(queue[i], messageId)) queue.splice(i, 1);
            }
        }
    }
    for (const [controller, owner] of [...ttsFetchAborts]) {
        if (belongsToMessage({ messageId: owner }, messageId)) {
            try {
                controller.abort();
            } catch (err) {
                // abort() on a settled fetch is a documented no-op; anything
                // else means a broken AbortController implementation.
                console.warn("cancelTtsGenerationForCurrentReply: abort() failed:", err);
            }
        }
    }
    // Only note what was actually cancelled: a reply that finished its audio
    // before the stop has nothing to explain, and a "cancelled" line under a
    // fully voiced reply would be a lie.
    if (isKnownMessageId(messageId) && hadPendingTtsWork(messageId)) {
        noteTtsCancelledForReply(messageId);
    }
}

/**
 * Was there still TTS work owed for this message when the stop landed?
 * Streaming replies may have an empty queue right now but more sentences
 * coming (the LLM stream is still open) — that counts as pending work.
 */
function hadPendingTtsWork(messageId) {
    if (!isKnownMessageId(messageId)) return false;
    if (isStreaming) return true;
    return ttsRequestQueue.some(item => belongsToMessage(item, messageId))
        || audioBufferQueue.some(item => belongsToMessage(item, messageId))
        || [...ttsFetchAborts.values()].some(owner => belongsToMessage({ messageId: owner }, messageId));
}

/**
 * Stop every active BufferSource. Each source is removed from the set
 * BEFORE stop() so its async onended handler is a harmless no-op; the
 * try/catch covers the browser race where a source ends naturally
 * between the set iteration and the stop() call (stop() then throws
 * InvalidStateError, but onended has already done the cleanup).
 */
function stopAllAudioSources() {
    for (const source of [...activeAudioSources]) {
        activeAudioSources.delete(source);
        try {
            source.stop();
        } catch (err) {
            // The source ended naturally a moment ago: nothing left to stop.
            console.warn("stopAllAudioSources: source already ended:", err);
        }
    }
}

/* ==========================================================================
   Playback transport (docs/spec-play-playback-comprehensive.md, R1-R6)
   ========================================================================== */

/**
 * The transport state (§2-E5). ONE active transport at a time:
 *  - phase:   "idle" | "playing" | "paused"
 *  - mode:    "live" (the sentences of a streaming reply) or "sequence"
 *             (a bubble selected via an R5/R6 click); null when idle.
 *  - items:   ordered sequence items. live: the DISTINCT buffers already
 *             started for the message (skip-back walks this list);
 *             sequence: {btnEl, filename, roomName} per bubble button.
 *  - index:   position of the current item within items (-1 when none).
 *  - session: incremented on every start/cancel. Every async guard (the
 *             sequence loop, fetch continuations, nav polls) compares
 *             against it, so a cancelled transport's stale callbacks are
 *             harmless no-ops — the same trick the stop button uses with
 *             the activeAudioSources set.
 */
const playbackState = {
    phase: "idle",
    mode: null,
    messageId: null,
    roomId: null,
    items: [],
    index: -1,
    session: 0,
};

// Live-mode illuminator bookkeeping (R1): the replay buttons injected for
// a message's sentences, in injection order (= sentence order), keyed by
// message ID. NOT cleared per transport — a mute lift mid-drain resumes
// the same message's sentences and must light the SAME button as before;
// resetPlaybackTransport() (room switch / new chat) is the only clear.
const liveButtons = new Map();

// Ownership token for the illuminator: setIlluminator() hands one out,
// clearIlluminatorFor() only clears when the token is still current, so
// a playback ending late can never darken a NEWER playback's light.
let illuminatorToken = 0;

// The BufferSource the transport is currently playing (set by
// playAudioSource, cleared by stopCurrentTransportSource). Skip/restart
// navigation stops it to end the current item early; onended (natural or
// stopped) is the single cleanup path, exactly as the stop button knows.
let lastAudioSource = null;

// Sequence navigation state (R3/R4). sequenceNavRequest is consumed by
// the sequence loop / live queue chain; skipBackPresses counts presses
// of the skip-back button within one operation (first press restarts the
// current item, later presses step back — R3).
let sequenceNavRequest = null;
let skipBackPresses = 0;

/**
 * R1 illuminator: light `btnEl` as the item currently playing. Every
 * other lit button goes dark first — "when the current item changes,
 * the previous button's illumination is cleared". Returns an ownership
 * token for clearIlluminatorFor().
 */
function setIlluminator(btnEl) {
    clearIlluminator();
    const token = ++illuminatorToken;
    if (btnEl && btnEl.isConnected !== false) {
        btnEl.classList.add("audio-item-active");
    }
    return token;
}

function clearIlluminator() {
    illuminatorToken += 1; // invalidate any outstanding tokens
    if (typeof document === "undefined" || !document.querySelectorAll) return;
    for (const el of document.querySelectorAll(".audio-item-active, .audio-item-paused")) {
        el.classList.remove("audio-item-active");
        el.classList.remove("audio-item-paused");
    }
}

function clearIlluminatorFor(token) {
    if (token === illuminatorToken) clearIlluminator();
}

/**
 * R2 pause: freeze the SHARED AudioContext. The current item stays at
 * its exact position (same item, same offset — the Web Audio clock
 * simply stops), and every queue chain waits: onended cannot fire on a
 * frozen clock, so processAudioBufferQueue's await (and the sequence
 * loop's) hold until resume. The fetch/persist pipeline keeps running
 * (R2 binding: only playback freezes).
 */
function pausePlayback() {
    const tr = playbackState;
    if (tr.phase !== "playing") return;
    tr.phase = "paused";
    if (audioCtx && audioCtx.state === "running") audioCtx.suspend();
    markIlluminatorPaused(true);
    updateTransportButtonUI();
}

function resumePlayback() {
    const tr = playbackState;
    if (tr.phase !== "paused") return;
    tr.phase = "playing";
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
    markIlluminatorPaused(false);
    updateTransportButtonUI();
}

function markIlluminatorPaused(paused) {
    if (typeof document === "undefined" || !document.querySelectorAll) return;
    for (const el of document.querySelectorAll(".audio-item-active")) {
        if (paused) el.classList.add("audio-item-paused");
        else el.classList.remove("audio-item-paused");
    }
}

/**
 * Pause/play button action (R2): playing → pause, paused → resume. No-op
 * when no transport is active (the button is disabled then anyway).
 */
function togglePausePlayback() {
    const tr = playbackState;
    if (tr.phase === "playing") pausePlayback();
    else if (tr.phase === "paused") resumePlayback();
}

/**
 * Transport-button enable/disable + the pause button's icon state, R2's
 * "mirror the stop button's enable/disable discipline": enabled iff
 * something is playing or paused. The three buttons are null in suites
 * that never build the header markup — every touch is null-guarded.
 * The STOP button is deliberately NOT touched here: its enable/disable
 * stays updateStopButtonUI()'s alone (R7).
 */

function updateTransportButtonUI() {
    const tr = playbackState;
    const active = tr.phase !== "idle";
    // E1 position tooltip: "sentence 3 of 7" while a transport is active,
    // live-updated on every state change.
    const position = active && tr.items.length > 0
        ? ` — sentence ${tr.index + 1} of ${tr.items.length}`
        : "";
    if (pausePlayBtn) {
        pausePlayBtn.disabled = !active;
        const paused = tr.phase === "paused";
        pausePlayBtn.innerHTML = paused ? "\u25B6\uFE0E" : "\u23F8\uFE0E";
        pausePlayBtn.title = (paused ? "Resume playback" : "Pause playback") + position;
        if (pausePlayBtn.setAttribute) {
            pausePlayBtn.setAttribute("aria-label", pausePlayBtn.title);
        }
    }
    if (skipBackBtn) {
        skipBackBtn.disabled = !active;
        skipBackBtn.title = "Previous sentence (restarts current)" + position;
        if (skipBackBtn.setAttribute) {
            skipBackBtn.setAttribute("aria-label", skipBackBtn.title);
        }
    }
    if (skipForwardBtn) {
        skipForwardBtn.disabled = !active;
        skipForwardBtn.title = "Next sentence" + position;
        if (skipForwardBtn.setAttribute) {
            skipForwardBtn.setAttribute("aria-label", skipForwardBtn.title);
        }
    }
}

/**
 * Clear the transport state WITHOUT touching the audio queues, the mute,
 * or the sources themselves — for the callers that already stopped
 * everything (Stop) or that must leave in-flight audio alone (a new user
 * prompt resumes whatever was queued — existing semantics).
 *
 * The paused state is always cleared (R2 binding): a frozen context is
 * resumed so LATER playback is audible. This is never "resume then
 * stop": the caller stopped the sources BEFORE this ran (Stop), so the
 * resumed clock finds nothing to play, and a resume that happens with no
 * sources at all is silent by construction.
 */
function clearPlaybackTransport() {
    const tr = playbackState;
    const wasPaused = tr.phase === "paused";
    tr.session += 1;
    tr.phase = "idle";
    tr.mode = null;
    tr.messageId = null;
    tr.roomId = null;
    tr.items = [];
    tr.index = -1;
    sequenceNavRequest = null;
    skipBackPresses = 0;
    clearIlluminator();
    if (wasPaused && audioCtx && audioCtx.state === "suspended") {
        audioCtx.resume();
    }
    updateTransportButtonUI();
}

/**
 * Full teardown for an R5/R6 selection takeover (spec: "playback of the
 * other (paused or playing) sequence is CANCELLED"): stop the current
 * source, drop every queued/aborted piece of work belonging to the
 * cancelled LIVE message so it cannot resume between the new sequence's
 * items, and invalidate the session. Sequence-mode transports carry no
 * pipeline work (their items are persisted files fetched on demand), so
 * the queue drops are live-mode-only.
 */
function cancelActiveTransport() {
    const tr = playbackState;
    const wasPaused = tr.phase === "paused";
    const cancelledMessageId = tr.messageId;
    const wasLive = tr.mode === "live";
    tr.session += 1;
    sequenceNavRequest = null;
    skipBackPresses = 0;
    stopCurrentTransportSource();
    if (wasLive && isKnownMessageId(cancelledMessageId)) {
        for (const queue of [audioQueue, ttsRequestQueue, audioBufferQueue]) {
            for (let i = queue.length - 1; i >= 0; i -= 1) {
                if (belongsToMessage(queue[i], cancelledMessageId)) queue.splice(i, 1);
            }
        }
        for (const [controller, owner] of [...ttsFetchAborts]) {
            if (belongsToMessage({ messageId: owner }, cancelledMessageId)) {
                try {
                    controller.abort();
                } catch (err) {
                    console.warn("cancelActiveTransport: abort() failed:", err);
                }
            }
        }
    }
    tr.phase = "idle";
    tr.mode = null;
    tr.messageId = null;
    tr.roomId = null;
    tr.items = [];
    tr.index = -1;
    clearIlluminator();
    // A cancelled PAUSED transport hands the context to the NEW sequence
    // that is about to start: it must play, so the freeze is lifted.
    if (wasPaused && audioCtx && audioCtx.state === "suspended") {
        audioCtx.resume();
    }
    updateTransportButtonUI();
}

/** Stop the source the transport is currently playing (skip/nav). */
function stopCurrentTransportSource() {
    if (!lastAudioSource) return;
    const source = lastAudioSource;
    lastAudioSource = null;
    try {
        source.stop();
    } catch (err) {
        // Already ended/stopped a moment ago: nothing left to stop.
    }
}

/**
 * Register the live playback of one decoded sentence buffer (R1/R2/R3):
 * called from processAudioBufferQueue right before the buffer starts.
 * Establishes (or continues) the live transport for the sentence's
 * message and lights that sentence's replay button.
 */
function noteLivePlaybackStart(item) {
    const tr = playbackState;
    const messageId = item.messageId;
    if (!isKnownMessageId(messageId)) return;
    // The same message this transport is already playing? Continue it.
    // Anything else — a different message, or a cleared/idle transport
    // (after a mute lift, a cancel, or a completed reply) — starts a new
    // one: session++ invalidates every stale async guard at once.
    const sameMessage = belongsToMessage({ messageId: tr.messageId }, messageId);
    if (!(tr.mode === "live" && sameMessage && tr.phase !== "idle")) {
        tr.session += 1;
        tr.mode = "live";
        tr.messageId = messageId;
        tr.roomId = currentChatRoom;
        tr.items = [];
        tr.index = -1;
    }
    // A skip-back restart re-inserts an ALREADY-PLAYED buffer: same item,
    // same position — identity match, not a new append.
    let idx = -1;
    for (let i = 0; i < tr.items.length; i += 1) {
        if (tr.items[i].buffer === item.buffer) { idx = i; break; }
    }
    if (idx === -1) {
        tr.items.push({ buffer: item.buffer });
        idx = tr.items.length - 1;
        // A NEW sentence starting by natural progression: the next
        // skip-back press is a "first press" (restart) again. A restart
        // re-insert (idx found above) must NOT reset — the press sequence
        // is one operation until the item list itself moves on.
        skipBackPresses = 0;
    }
    tr.index = idx;
    tr.phase = "playing";
    sequenceNavRequest = null;
    updateTransportButtonUI();
    // Illuminator: the button injected for THIS sentence ordinal — if the
    // fetch pipeline has injected it yet (it can lag playback;
    // noteLiveAudioButton() catches the late case up).
    const buttons = liveButtons.get(messageId);
    setIlluminator(buttons ? buttons[idx] || null : null);
}

/**
 * R1 late-injection catch-up: a sentence's replay button is injected by
 * fetchTTS AFTER its audio arrives, which can be after playback of an
 * earlier sentence already started (pipelining). If the button being
 * injected belongs to the sentence playing RIGHT NOW, light it at once;
 * buttons for sentences that already passed or have not started stay
 * dark — a passed item is not the current item.
 */
function noteLiveAudioButton(messageId, btnEl) {
    if (!isKnownMessageId(messageId)) return;
    let list = liveButtons.get(messageId);
    if (!list) { list = []; liveButtons.set(messageId, list); }
    list.push(btnEl);
    const tr = playbackState;
    const isLiveForMessage = tr.mode === "live"
        && belongsToMessage({ messageId: tr.messageId }, messageId);
    if (isLiveForMessage && tr.phase === "playing"
            && tr.index === list.length - 1) {
        setIlluminator(btnEl);
    }
}

/**
 * Retire a FINISHED live transport: its message's playback has drained
 * and nothing more can arrive (no queued sentences, no in-flight fetch
 * of its own, the LLM stream is not still feeding it). Called from
 * processAudioBufferQueue's empty-queue path — the only moment every
 * chain converges. Anything still pending keeps the transport alive; a
 * late sentence simply restarts it via noteLivePlaybackStart().
 */
function maybeCompleteLiveTransport() {
    const tr = playbackState;
    if (tr.mode !== "live" || !isKnownMessageId(tr.messageId)) return;
    if (ttsRequestQueue.length > 0 || audioBufferQueue.length > 0) return;
    // The global isStreaming flag only counts while THIS message is the
    // one still streaming; another reply streaming says nothing about it.
    if (isStreaming && belongsToMessage({ messageId: currentAssistantMessageId },
                                        tr.messageId)) return;
    for (const owner of ttsFetchAborts.values()) {
        if (belongsToMessage({ messageId: owner }, tr.messageId)) return;
    }
    clearPlaybackTransport();
}

/**
 * Full context switch (room switch, new chat): the transport's buttons
 * went away with the old display and its liveButtons entries point at
 * detached nodes. Clears the state AND the button ledger — sources and
 * queues are NOT touched (context switches never did; R6's scope limit
 * is about selections, and a switch is not a selection).
 */
function resetPlaybackTransport() {
    clearPlaybackTransport();
    liveButtons.clear();
}

/* ==========================================================================
   Sequence navigation (spec R3/R4) and bubble sequences (R5/R6 clicks)
   ========================================================================== */

/**
 * Navigate the transport to `index` in either mode. The caller has
 * already clamped (see skipBack/skipForward); this dispatches:
 *  - live: re-queue the target buffer at the HEAD of audioBufferQueue (a
 *    skip must play ahead of sentences the fetch pipeline already queued
 *    behind the current one). noteLivePlaybackStart()'s buffer-identity
 *    match keeps the index stable across the re-queue.
 *  - sequence: drop a nav request for the frozen/awaiting runSequence
 *    loop, consumed at its next loop head.
 * While PAUSED both paths navigate and STAY paused (R2 binding): the
 * bookkeeping and the illuminator move now; playback resumes only when
 * the user resumes.
 */
function navigateTo(index) {
    const tr = playbackState;
    if (index < 0 || index >= tr.items.length) return; // clamp (R3/R4)
    if (tr.mode === "live") liveNavTo(index);
    else if (tr.mode === "sequence") sequenceNavTo(index);
}

function liveNavTo(index) {
    const tr = playbackState;
    stopCurrentTransportSource();
    const item = tr.items[index];
    tr.index = index;
    const buttons = liveButtons.get(tr.messageId);
    setIlluminator(buttons ? buttons[index] || null : null);
    if (tr.phase === "paused") markIlluminatorPaused(true);
    // Head of the queue: the skip target preempts fetched-but-unplayed
    // sentences; they follow afterwards as the stream's own tail.
    audioBufferQueue.unshift({ messageId: tr.messageId, buffer: item.buffer });
    // While paused the chain is frozen on the deferred end — the unshifted
    // target is picked up by the chain's own recursion when it resumes.
    if (tr.phase !== "paused") processAudioBufferQueue();
}

function sequenceNavTo(index) {
    const tr = playbackState;
    stopCurrentTransportSource();
    tr.index = index;
    sequenceNavRequest = { session: tr.session, index };
    setIlluminator(tr.items[index] ? tr.items[index].btnEl : null);
    if (tr.phase === "paused") markIlluminatorPaused(true);
    // The loop's current await resolves on the stop; at its next head it
    // consumes the request (and, while paused, stays frozen until resume).
}

/**
 * R3 skip-back: the FIRST press of an operation restarts the current item
 * from the beginning; later presses step back one item; at the sequence
 * head further presses restart the head item — idempotent, no wrap,
 * no error (R3's clamp). The press counter resets when a NEW item starts
 * playing by natural progression, so the next ⏮ is a "first press" again.
 */
function skipBack() {
    const tr = playbackState;
    if (tr.phase === "idle" || tr.index < 0) return;
    skipBackPresses += 1;
    const target = skipBackPresses === 1 ? tr.index : Math.max(0, tr.index - 1);
    navigateTo(target);
}

/**
 * R4 skip-forward: one item forward. At the sequence tail this clamps —
 * an idempotent no-op (the track's choice; consistent and tested), no
 * wrap, no cross-bubble jump. While paused: navigates and stays paused.
 */
function skipForward() {
    const tr = playbackState;
    if (tr.phase === "idle" || tr.index < 0) return;
    skipBackPresses = 0;
    const target = Math.min(tr.items.length - 1, tr.index + 1);
    // Tail clamp: target === current index means "already at the tail" —
    // an idempotent no-op, NOT a restart of the current item (R3's
    // restart-at-head is deliberate; R4's clamp-at-tail is a no-op).
    if (target === tr.index) return;
    navigateTo(target);
}

/**
 * Entry point for EVERY audio replay click (wired in chat.js). With both
 * Chat Behaviour settings OFF this is exactly the old single-item replay
 * (playPersistedAudio already carries the R2 paused-clear). With either
 * ON the click starts a bubble SEQUENCE: cancel whatever is playing (R6
 * "interrupt anything" / R5 restart) and play the clicked bubble's audio
 * files through the sequence tail, STARTING AT THE CLICKED ITEM in every
 * combination (docs/BUG-refresh-sequence-restart.md: the selection is
 * never silently ignored — the Captain's binding R5 wording and
 * PlaybackConfig's docstring both say "from the selection point"). The
 * flags gate sequence mode vs single-item replay; they no longer
 * disagree about where the sequence starts.
 */
function requestAudioPlayback(playBtn, roomName, filename, row) {
    if (!playbackRestartFullSequence && !playbackResumeFromSelection) {
        playPersistedAudio(roomName, filename, row);
        return;
    }
    startSequenceFromClick(playBtn, roomName, filename, row);
}

/**
 * Build a sequence transport from the clicked bubble's audio buttons
 * (DOM order = sequence order) and start it at the clicked item. Falls
 * back to the plain single-item replay when the row carries no buttons
 * (defensive: the click always comes from one, but a fallback that plays
 * SOMETHING beats a dead click).
 */
function startSequenceFromClick(playBtn, roomName, filename, row) {
    const buttons = row && row.querySelectorAll ? [...row.querySelectorAll(".audio-play-btn")] : [];
    const clickedIndex = buttons.indexOf(playBtn);
    if (clickedIndex === -1) {
        playPersistedAudio(roomName, filename, row);
        return;
    }
    // A manual replay click ends the stop button's mute — this very
    // sequence is the "user clicked a replay button" the mute yields to
    // (same contract as playPersistedAudio in chat.js). Without this,
    // stopAudioPlayback()'s mute-once early return would leave the stop
    // button enabled-but-dead for the whole sequence: a Stop pressed
    // mid-sequence would do nothing (visual QA defect D2, 2026-12-28).
    audioPlaybackStopped = false;
    // Selection precedence (docs/BUG-refresh-sequence-restart.md fix):
    // EVERY sequence start begins at the CLICKED item. The Captain's
    // binding R5 wording ("...starts from the user's selection point")
    // and PlaybackConfig's own docstring ("from the selection point")
    // both require it; the old merged-precedence line (R5-alone -> item
    // 0) silently ignored the selection — the refresh-restart bug. The
    // two flags still gate sequence mode vs single-item replay in
    // requestAudioPlayback(); WHERE the sequence starts is always the
    // selection, so R5-alone and R6-alone converge on click behaviour.
    const startIndex = clickedIndex;
    // R6 "interrupt anything" / R5 restart: cancel the current transport
    // (stops its source, drops the cancelled message's queue work).
    cancelActiveTransport();
    const tr = playbackState;
    tr.session += 1;
    tr.mode = "sequence";
    tr.messageId = row && isKnownMessageId(row.dataset.messageId) ? row.dataset.messageId : null;
    tr.roomId = roomName;
    tr.items = buttons.map((btn) => ({
        btnEl: btn,
        filename: btn.dataset.audioFile,
        roomName,
    }));
    tr.index = startIndex;
    tr.phase = "playing";
    skipBackPresses = 0;
    sequenceNavRequest = null;
    updateTransportButtonUI();
    runSequence(tr.session, startIndex);
}

/** Fetch + decode one persisted sequence file (the replay-click path). */
async function fetchSequenceItemBuffer(item) {
    const url = getAudioUrl(item.roomName, item.filename);
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Failed to fetch audio: HTTP ${resp.status}`);
    const arrayBuffer = await resp.arrayBuffer();
    if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    return audioCtx.decodeAudioData(arrayBuffer);
}

/**
 * The sequence loop: play items[fromIndex] through the tail, one await at
 * a time. Pause needs no special handling — the frozen clock holds the
 * await exactly as it holds the live queue chain (D4). Cancellation is
 * the session check: cancelActiveTransport() bumps it and the loop's
 * next guard fails; every stale continuation is a no-op. Tail behaviour
 * is R4's clamp: the loop simply ends (idempotent, no wrap).
 */
async function runSequence(session, fromIndex) {
    const tr = playbackState;
    const messageId = tr.messageId;
    let index = fromIndex;
    let litToken = -1;
    let highlighted = false;
    if (isKnownMessageId(messageId)) {
        beginSpeaking(messageId);
        highlighted = true;
    }
    while (tr.mode === "sequence" && tr.session === session) {
        // A nav request (skip buttons) preempts natural progression.
        let viaNav = false;
        if (sequenceNavRequest && sequenceNavRequest.session === session) {
            index = sequenceNavRequest.index;
            sequenceNavRequest = null;
            viaNav = true;
        }
        const item = tr.items[index];
        if (!item) break; // tail clamp (R4): end, no wrap
        tr.index = index;
        updateTransportButtonUI();
        litToken = setIlluminator(item.btnEl);
        if (!viaNav) skipBackPresses = 0; // natural progression: next ⏮ is a first press
        try {
            const buffer = await fetchSequenceItemBuffer(item);
            if (tr.mode !== "sequence" || tr.session !== session) break; // cancelled mid-fetch
            await playAudioSource(buffer);
        } catch (err) {
            // A failed fetch/decode ends the sequence (warn + stop): the
            // item is a persisted file that should exist; silently skipping
            // it would jump the bubble's audio out of order.
            console.warn("Sequence item playback failed:", err);
            break;
        }
        index += 1;
    }
    clearIlluminatorFor(litToken);
    if (highlighted && isKnownMessageId(messageId)) endSpeaking(messageId);
    // Retire the transport only if it is still ours and NOT paused: a
    // cancelled loop (session moved on) was already cleared by its
    // canceller; a paused one waits for the user's resume/stop.
    if (tr.mode === "sequence" && tr.session === session && tr.phase !== "paused") {
        clearPlaybackTransport();
    }
}

/* ==========================================================================
   Non-streaming TTS (enqueue full text after LLM finishes)
   ========================================================================== */

function enqueueTTS(personaName, text) {
    // Cancel-on-stop (docs/feature_cancel_tts_on_stop.md): while the mute
    // is engaged with the option ON, the current response is cancelled —
    // its sentences must not reach /api/tts. The next user prompt (or
    // replay click) clears the mute and TTS generates like normal again:
    // the cancellation is not sticky. With the option OFF the enqueue goes
    // through exactly as before — mute-only means fetched, persisted, but
    // never played (docs/feature_stop_button.md).
    if (ttsCancelOnStop && audioPlaybackStopped) {
        console.warn("TTS enqueue skipped (stop cancelled this reply's generation):",
                     previewForLog(text));
        return;
    }
    // Capture the current assistant message ID so this audio request
    // knows which message it belongs to, even if the global ID changes
    // before the async fetch completes.
    audioQueue.push({ personaName, text, messageId: currentAssistantMessageId });
    processAudioQueue();
}

async function processAudioQueue() {
    if (isPlayingAudio || audioQueue.length === 0) return;
    isPlayingAudio = true;

    const item = audioQueue.shift();
    try {
        const audioBuffer = await fetchTTS(item.personaName, item.text, item.messageId);
        // "Stop" is a mute, not a discard: fetchTTS already persisted this
        // audio and injected its replay button, so a muted item simply
        // skips the playback — and the highlight, since nothing is audible.
        // The flag is checked at playback start, so a mute lifted by the
        // next user prompt mid-fetch still lets this item play.
        if (audioBuffer && !audioPlaybackStopped) {
            // Brighten the row while this reply's audio plays.
            beginSpeaking(item.messageId);
            try {
                await playAudioSource(audioBuffer);
            } finally {
                endSpeaking(item.messageId);
            }
        }
    } catch (err) {
        if (isAbortError(err)) {
            // Cancel-on-stop aborted this fetch on purpose: the queue
            // entry was already dropped with the cancel, so there is
            // nothing to retry, no verdict to record, and nothing owed
            // under the bubble. The finally below re-enters the pipeline,
            // which now finds an empty queue.
            console.warn("TTS playback fetch aborted (cancel-on-stop):",
                         previewForLog(item.text));
            return;
        }
        // Same verdict path the streaming queue uses, and the same rule: the
        // SERVER says whether this is a permanent statement about this
        // persona's voice (no transcript while the connected engine demands
        // one, an unclonable clip), and the reason belongs under the bubble
        // where the user can read it — not in a console nobody opens. Nothing
        // to drop here: this queue holds one item per reply, but the verdict
        // set and the note are keyed by item.messageId, which enqueueTTS
        // already captured.
        if (isVoiceVerdict(err)) {
            handleUnvoiceableVerdict(item, err);
            console.warn("TTS playback refused:", err.status, err.refusal, err.detail);
        } else {
            // Loud on purpose. Worded neutrally on purpose too: this catch also
            // sees a bad base64 payload, a dead AudioContext, or a DOM throw
            // from the highlight, so it may not claim "not a voice verdict"
            // about an error that never reached /api/tts. What it DOES know is
            // the one thing worth knowing — no verdict was recorded, so the
            // next reply asks again — and the error object carries whatever
            // status/detail/refusal the request did get.
            //
            // (It deliberately does NOT branch on err.status to word this
            // better. The suite forbids reading a status in this file at all,
            // and "but this one is only for the log" is how that rule starts
            // having exceptions.)
            console.error("TTS playback failed with no voice verdict recorded;",
                          "the next reply will ask again:", err && err.detail, err);
        }
    } finally {
        isPlayingAudio = false;
        setTimeout(() => processAudioQueue(), 100);
    }
}

/* ==========================================================================
   Streaming TTS (sentence-by-sentence: fetch and play are pipelined)
   ========================================================================== */

/**
 * Words that take a "." without ending the sentence ("Mrs. Hudson", "vs. them").
 * Matched lowercase with dots removed. Deliberately short: a missed split only
 * makes one TTS chunk longer, while a wrong split audibly breaks a sentence.
 * Dotted forms ("e.g.", "i.e.", "U.S.") and initials are handled by a pattern
 * in isSentenceEnd(), so they are not listed here.
 */
const NON_TERMINAL_ABBREVIATIONS = new Set([
    "mr", "mrs", "ms", "mx", "dr", "prof", "sr", "jr", "st", "mt",
    "vs", "etc", "cf", "approx", "fig", "vol",
]);

/**
 * Candidate sentence boundaries:
 *   - . ! ? … (plus any closing quotes/brackets) followed by whitespace. The
 *     whitespace is required so a streamed "3." / "Mrs." is not cut before the
 *     next token shows whether it continues ("3.50", "Mrs. Hudson").
 *   - CJK 。！？ (plus closers), which are not followed by spaces.
 *   - a line break: list items and paragraphs are separate chunks even
 *     without punctuation.
 */
const SENTENCE_BOUNDARY_RE = /[.!?…]+["'”’»)\]]*(?=\s)|[。！？]+["'”’」』)\]]*|\n/g;

/**
 * Decide whether the punctuation `punct` really ends the sentence whose text
 * so far is `before`. Only a lone "." can be a false alarm.
 */
function isSentenceEnd(before, punct) {
    if (punct !== ".") return true;
    const word = (before.match(/\S+$/) || [""])[0];
    const bare = word.replace(/^["'“‘«(\[]+/, "");
    // "1." opening a line or chunk is a numbered-list marker, not a sentence.
    if (/^\d+$/.test(bare) && before.trim() === word) return false;
    // Initials and dotted abbreviations: "J. R. R. Tolkien", "U.S.", "e.g.".
    if (/^(?:[A-Za-z]\.)*[A-Za-z]$/.test(bare)) return false;
    return !NON_TERMINAL_ABBREVIATIONS.has(bare.replace(/\./g, "").toLowerCase());
}

/**
 * Split accumulated text into complete sentences.
 * Returns the sentences found and the remaining fragment, which is not yet
 * known to be complete (the caller flushes it when the response is done).
 */
function extractSentences(text) {
    const sentences = [];
    const boundary = new RegExp(SENTENCE_BOUNDARY_RE);
    let start = 0;
    let match;
    while ((match = boundary.exec(text)) !== null) {
        if (match[0] !== "\n" && !isSentenceEnd(text.slice(start, match.index), match[0])) {
            continue;
        }
        const end = match.index + match[0].length;
        const s = text.slice(start, end).trim();
        if (s) sentences.push(s);
        start = end;
    }
    return { sentences, remaining: text.slice(start) };
}

/**
 * Append a token to the sentence buffer and queue any newly complete sentences.
 */
function accumulateForTTS(token, personaName) {
    sentenceBuffer += token;
    const { sentences, remaining } = extractSentences(sentenceBuffer);
    sentenceBuffer = remaining;
    for (const sentence of sentences) {
        enqueueStreamingTTS(personaName, sentence);
    }
}

/** Push a sentence into the fetch queue and kick off the fetch pipeline. */
function enqueueStreamingTTS(personaName, text) {
    // Cancel-on-stop: same gate as enqueueTTS() — see there for the full
    // reasoning. A cancelled reply's sentences never reach /api/tts; the
    // next prompt's sentences generate as normal.
    if (ttsCancelOnStop && audioPlaybackStopped) {
        console.warn("streaming TTS skipped (stop cancelled this reply's generation):",
                     previewForLog(text));
        return;
    }
    // Stamp the current message ID at enqueue time. It was issued by the
    // server in the "start" event, so it is already correct for this
    // response — no backfilling needed when "done" arrives.
    const messageId = currentAssistantMessageId;
    // The engine has already refused THIS message's voice: its verdict is
    // about the engine/persona pairing, not about this sentence, so asking
    // again buys the same answer at the price of a serialized synthesis slot.
    // Messages with no verdict of their own are untouched — a late 422 from an
    // earlier responder must not mute the one currently streaming.
    if (isKnownMessageId(messageId) && ttsBrokenMessageIds.has(messageId)) {
        console.warn("streaming TTS skipped (voice already refused for this message):",
                     previewForLog(text));
        return;
    }
    // No round trip for a chunk with no letters in it at all — see isSpeakableText.
    if (!isSpeakableText(text)) {
        console.warn("streaming TTS skipped (no letters to voice):", previewForLog(text));
        return;
    }
    ttsRequestQueue.push({ personaName, text, messageId });
    processTTSRequests();
}

/**
 * Does this chunk contain anything at all that a TTS engine could voice?
 *
 * The streaming splitter breaks on "." AND on every newline, so a fragment of
 * reply scaffolding arrives as its own whole request: a closing code fence, a
 * `|---|` table rule, a bare "...", a timestamp line, an emoji-only line.
 * None of those contains a single letter, and no engine in the tts-serve
 * catalogue speaks them, so the round trip is worthless — drop the chunk with
 * a console line instead of paying for it.
 *
 * This test is about FORM, never about SCRIPT (issue #169). It used to hard-
 * code LuxTTS' tokenizer (`[A-Za-z\u00C0-\u024F\u4E00-\u9FFF]`) as an app-wide
 * rule, and one engine's script coverage is not every engine's spec: a persona
 * answering in Cyrillic, kana, Hangul, Greek or Arabic had every sentence
 * dropped client-side — zero `/api/tts` requests, no `.tts-note`, no 422, only
 * a console line — on engines that advertise exactly those languages
 * (server_qwen3TTS ships ru/ja/ko, server_indexTTS ships ar, server_ming3TTS
 * ships ja/ko). Which scripts a voice can carry is a property of the ENGINE,
 * and the engine is the authority here: it answers its own coverage with a 422
 * sentence, and handleUnvoiceableVerdict turns that into the user-facing note.
 *
 * Bias towards "speakable", same as ever: a chunk this calls speakable costs
 * at most the request we would have made anyway; a chunk it wrongly calls
 * unspeakable silently deletes words from the user's audio.
 */
function isSpeakableText(text) {
    return /\p{L}/u.test(String(text ?? ""));
}

/** A chunk preview for the console: long LLM replies are not log material. */
function previewForLog(text) {
    const oneLine = String(text ?? "").replace(/\s+/g, " ").trim();
    return oneLine.length > 60 ? `${oneLine.slice(0, 60)}…` : oneLine;
}

/**
 * Forget the resilience verdicts of the previous reply.
 *
 * Called on every "start" event, in BOTH modes (the call sits outside the
 * `ttsStreaming` guard in chat.js): a new assistant reply is a fresh chance,
 * so one persona's broken voice never mutes the session. Non-streaming has to
 * be included because `processAudioQueue` feeds this same set and nothing else
 * ever drains it. Clearing the whole set is safe because verdicts are only
 * ever useful for the reply they were earned by: a later reply of the same
 * persona re-asks once and, if the voice is still broken, re-earns the
 * verdict for its own message ID.
 */
function resetTtsReplyState() {
    ttsBrokenMessageIds.clear();
}

/**
 * Apply one engine "this voice cannot be had" verdict to one message.
 *
 * Records the verdict against the message that ASKED, drops that message's
 * queued sentences, and shows the engine's reason on that message's row. All
 * three are keyed to the asking message on purpose: the fetch that failed can
 * resolve long after the LLM stream moved on to the next responder, so the
 * "current" row/ID at verdict time belongs to somebody else's reply.
 *
 * The WHOLE message pays for one refusal. For a reply in a language the
 * connected engine has no voice for, that is the point. For a mixed-script
 * reply it is a real cost (the refusal was about one sentence's script, and
 * the sibling sentences never got to argue), and it is accepted rather than
 * worked around: any client-side rule fine enough to tell those two cases
 * apart is a script table again, which is the bug #169 was. Pinned by
 * tests/test_tts_resilience.js — see the note on ttsBrokenMessageIds.
 *
 * An item with NO message ID condemns nothing at all (issue #174). The ID is
 * stamped from the "start" event, so it is missing only when the server never
 * sent one (an older backend, or a token that arrived before the ID was
 * adopted) — and then it is missing for EVERY responder in the turn, so it
 * identifies no message in particular. Judging `null` would be guessing at an
 * owner, and guessing wrong mutes an innocent responder; asking the next
 * sentence of an unidentified reply and hearing the same 422 again is the
 * cheaper mistake. Both callers still log the refusal after this returns, so
 * the verdict is never silently swallowed.
 */
function handleUnvoiceableVerdict(item, err) {
    if (!isKnownMessageId(item.messageId)) {
        console.warn("TTS voice verdict left unattributed (no message ID on the asking item):",
                     previewForLog(item.text));
        return;
    }
    ttsBrokenMessageIds.add(item.messageId);
    dropQueuedSentencesOfMessage(item.messageId);
    noteTtsUnavailableForReply(item.messageId, err.detail || err.message);
}

/**
 * Does this queued request belong to the message identified by `messageId`?
 *
 * Both sides must be known IDs before they are allowed to be equal — the one
 * comparison of message IDs in the whole frontend, and the only place that may
 * write `===` between two of them (grep guard in tests/test_tts_resilience.js).
 * Two items stamped `null` compare equal, and the question "whose sentences are
 * these?" answered about an unidentified message must be *nobody's*, not
 * "everybody unidentified" — that equality was issue #174.
 */
function belongsToMessage(item, messageId) {
    return isKnownMessageId(messageId)
        && isKnownMessageId(item && item.messageId)
        && item.messageId === messageId;
}

/**
 * Drop the queued sentences of one message; every other message's sentences
 * stay queued (this verdict says nothing about them). Splice backwards so the
 * remaining indexes stay valid as items are removed.
 *
 * No separate empty-ID guard: belongsToMessage() already refuses to identify a
 * message by an unknown ID, so an unidentified caller drops nothing.
 */
function dropQueuedSentencesOfMessage(messageId) {
    for (let i = ttsRequestQueue.length - 1; i >= 0; i -= 1) {
        if (belongsToMessage(ttsRequestQueue[i], messageId)) ttsRequestQueue.splice(i, 1);
    }
}

/**
 * Insert one short muted line under a reply's bubble. Shared by the
 * "voice unavailable" verdict note and the cancel-on-stop note
 * (docs/feature_cancel_tts_on_stop.md) so both render with the same
 * placement, styling, and guard behavior.
 *
 * Best-effort by design: a missing row (deleted mid-playback, room switched
 * away) or a stub DOM without createElement is not an error worth throwing
 * inside a fetch chain. Message IDs are server-issued UUIDs, so they are safe
 * inside the attribute selector unescaped.
 */
function insertTtsNote(messageId, text, className) {
    const cls = className || "tts-note";
    if (!isKnownMessageId(messageId) || typeof document === "undefined" || !document.createElement) return;
    const row = typeof messagesEl !== "undefined" && messagesEl
        ? messagesEl.querySelector(`.message-row[data-message-id="${messageId}"]`)
        : null;
    if (!row || !row.appendChild) return;
    const content = row.querySelector(".bubble-content") || row;
    const note = document.createElement("div");
    note.className = cls;
    note.textContent = text;
    const anchor = content.querySelector(".message-actions")
        || content.querySelector(".message-delete-btn");
    if (anchor) {
        content.insertBefore(note, anchor);
    } else {
        content.appendChild(note);
    }
}

/**
 * The verdict note: the engine's own reason, under the reply the user asked
 * for. Kept as a named wrapper so the existing suites' grep for it keeps
 * passing and the wording stays in one place.
 */
function noteTtsUnavailableForReply(messageId, reason) {
    insertTtsNote(messageId, `Voice unavailable for this reply: ${reason}`);
}

/**
 * The cancel-on-stop note (docs/feature_cancel_tts_on_stop.md): shown under
 * a reply whose TTS generation the stop click cancelled. The user stopped the
 * voice deliberately; the note explains why the reply is silent and keeps the
 * row from looking broken. No dangling replay button — nothing was fetched,
 * so none exists.
 */
function noteTtsCancelledForReply(messageId) {
    insertTtsNote(messageId, "TTS generation cancelled", "tts-cancel-note");
}

/**
 * Fetch TTS for queued sentences serially (to preserve order).
 * Runs concurrently with audio playback so the next sentence's audio
 * is ready by the time the current one finishes playing.
 */
async function processTTSRequests() {
    if (isFetchingTTS || ttsRequestQueue.length === 0) return;
    isFetchingTTS = true;

    const item = ttsRequestQueue.shift();
    try {
        const audioBuffer = await fetchTTS(item.personaName, item.text, item.messageId);
        if (audioBuffer) {
            // Carry the message ID into the playback queue so the row can be
            // brightened while its sentences play (see processAudioBufferQueue).
            audioBufferQueue.push({ buffer: audioBuffer, messageId: item.messageId });
            processAudioBufferQueue();
        }
    } catch (err) {
        if (isAbortError(err)) {
            // Cancel-on-stop aborted this fetch on purpose: the sentence
            // was dropped with the cancel, so nothing is owed to the
            // server, no verdict applies, and the bubble keeps its text.
            // The finally below re-enters the pipeline, which now finds
            // an empty queue — no stuck state behind the stop button.
            console.warn("TTS streaming fetch aborted (cancel-on-stop):",
                         previewForLog(item.text));
            return;
        }
        // The server decides whether this failure is a verdict on the voice;
        // see isVoiceVerdict. When it is one, every remaining sentence of this
        // message would hear the same answer, so drop them and show its reason.
        // When it is not — an engine hiccup, or a request the backend never
        // accepted — the next sentence is a DIFFERENT request and gets asked.
        if (isVoiceVerdict(err)) {
            handleUnvoiceableVerdict(item, err);
            console.warn("TTS streaming fetch refused:", err.status, err.refusal, err.detail);
        } else {
            // Loud on purpose: a synthesis failure with no refusal class is
            // either an engine hiccup or a malformed request from this very
            // file. The second one used to hide inside the breaker above.
            console.error("TTS streaming fetch failed (not a voice verdict):",
                          err.status, err.detail);
        }
    } finally {
        isFetchingTTS = false;
        // Immediately fetch the next sentence if one is waiting
        setTimeout(() => processTTSRequests(), 0);
    }
}

/**
 * Play decoded audio buffers in order, with a small gap between sentences.
 * Runs independently of the fetch pipeline so playback starts as soon as
 * the first buffer is ready.
 */
async function processAudioBufferQueue() {
    if (isPlayingAudioBuffer) return;
    if (audioBufferQueue.length === 0) {
        // Empty queue + nothing playing: the one moment every chain
        // converges — retire a finished live transport so the transport
        // buttons mirror reality (spec R1-R3 disabled-state discipline).
        maybeCompleteLiveTransport();
        return;
    }
    isPlayingAudioBuffer = true;

    const item = audioBufferQueue.shift();
    if (audioPlaybackStopped) {
        // "Stop" is a mute, not a discard: this buffer was already fetched
        // and persisted (replay button included) by processTTSRequests, so
        // a muted item just drains the queue silently — no playback, no
        // highlight, no inter-sentence gap. The flag is checked per item,
        // so a mute lifted mid-drain resumes playback on the very next one.
        isPlayingAudioBuffer = false;
        setTimeout(processAudioBufferQueue, 0);
        return;
    }
    // Transport state + per-item illuminator (spec R1/R2/R3): this
    // sentence's playback belongs to the live transport; the restart
    // re-insert path (skip-back) matches by buffer identity.
    noteLivePlaybackStart(item);
    // Brighten the row while this sentence plays.
    beginSpeaking(item.messageId);
    try {
        await playAudioSource(item.buffer);
        await new Promise(resolve => setTimeout(resolve, 80)); // brief inter-sentence gap
    } catch (err) {
        console.warn("Audio buffer playback error:", err);
    } finally {
        isPlayingAudioBuffer = false;
        endSpeaking(item.messageId);
        // The recursive call below re-highlights the next sentence in the
        // same tick, so consecutive sentences of one message never paint a
        // flicker across the inter-sentence gap.
        processAudioBufferQueue();
    }
}

/* ==========================================================================
   Shared TTS helpers
   ========================================================================== */

/**
 * Build the error a failed /api/tts carries: the refusal class the server
 * decided on (`refusal`, the ONLY thing the pipeline acts on), the sentence it
 * wrote for the user (`detail`), and the HTTP status for the console.
 */
function ttsRequestError(status, detail, refusal) {
    const err = new Error(`TTS request failed: HTTP ${status}`);
    err.status = status;
    err.detail = detail;
    err.refusal = refusal || null;
    return err;
}

/**
 * Read a failed /api/tts response into the two facts it carries.
 *
 * `refusal` is the server's own classification — "is this a permanent verdict
 * on this persona's voice?" — and it is the ONLY reason the client gets to
 * decide that (see isVoiceVerdict). Null when the body does not carry it, and
 * a body WITHOUT the key is provably not this app's answer: the router stamps
 * every one of its failure bodies (app/routers/tts.py::_failure_body), so a
 * missing key means FastAPI rejected the request model, or a proxy answered
 * instead of us. Neither says anything about a voice.
 *
 * `detail` is verbatim when it is a sentence; anything else (a validation list,
 * a foreign envelope) is serialized — that form is LOG material, never bubble
 * material, and only a refused `refusal` ever puts it on screen.
 */
async function readTtsErrorBody(resp) {
    let body;
    try {
        body = await resp.json();
    } catch (err) {
        // Non-JSON body (a proxy's HTML error page, an empty 502).
        return { detail: `HTTP ${resp.status}`, refusal: null };
    }
    const refusal = body && typeof body.refusal === "string" && body.refusal
        ? body.refusal
        : null;
    const detail = body && typeof body.detail === "string" && body.detail
        ? body.detail
        : JSON.stringify(body);
    return { detail, refusal };
}

/**
 * Did the SERVER classify this failure as a permanent verdict on the voice?
 *
 * The browser no longer reads HTTP numbers to decide that, deliberately
 * (issue #173). `/api/tts` answers 422 for two unrelated things: the verdicts
 * worth muting a reply over, and FastAPI rejecting the request BODY
 * (`TTSRequest.text` is min_length=1) before the handler ever ran. Classifying
 * both as "this persona cannot speak" muted replies that had a perfectly good
 * voice — the next sentence is a different, valid request — and printed a
 * serialized validation list under the bubble accusing a voice that was fine.
 * The server already knows which is which; it now says so.
 *
 * A refusal-less failure is NOT silence-by-another-name either: the remaining
 * sentences stay queued and keep asking, and the caller logs it as the bug it
 * probably is.
 */
function isVoiceVerdict(err) {
    return Boolean(err && typeof err.refusal === "string" && err.refusal);
}

/**
 * Did the stop button abort this fetch on purpose (cancel-on-stop)?
 *
 * A fetch aborted through its AbortController rejects with a DOMException
 * named "AbortError" (test harnesses reject with a plain Error carrying the
 * same name). That is neither a voice verdict nor an engine hiccup: the
 * sentence was dropped with the cancel, so the pipeline owes the server no
 * retry and the bubble no verdict — it just must not fall into the verdict
 * path or the loud-failure path below.
 */
function isAbortError(err) {
    return Boolean(err && err.name === "AbortError");
}

/**
 * Fetch TTS audio from the server and persist it to disk.
 *
 * @param {string} personaName - Which persona to synthesize for.
 * @param {string} text - Text to synthesize.
 * @param {string|null} messageId - The message ID this audio belongs to.
 *   Stamped at enqueue time from the "start" event, so it is correct
 *   regardless of when this fetch resolves.
 * @throws {Error} with `.status`, `.detail` and the server's `.refusal` class
 *   on a non-2xx response, so the pipeline can tell a voice verdict from a
 *   hiccup without reading the status (isVoiceVerdict). An aborted fetch
 *   (cancel-on-stop) rejects with the AbortController's "AbortError"
 *   (isAbortError).
 */
async function fetchTTS(personaName, text, messageId) {
    // Cancel-on-stop (docs/feature_cancel_tts_on_stop.md): while the option
    // is ON, every in-flight fetch carries an AbortController registered in
    // ttsFetchAborts with the message it synthesizes for, so the stop button
    // can abort exactly the stopped response's fetches. With the option OFF
    // nothing is registered and `signal` stays undefined — the request goes
    // out byte-for-byte as before the feature.
    let controller = null;
    if (ttsCancelOnStop) {
        controller = new AbortController();
        ttsFetchAborts.set(controller, messageId);
    }
    try {
        const resp = await fetch("/api/tts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text, persona_name: personaName }),
            signal: controller ? controller.signal : undefined,
        });

        if (!resp.ok) {
            const { detail, refusal } = await readTtsErrorBody(resp);
            console.warn("TTS request failed:", resp.status, refusal || "no-refusal", detail);
            throw ttsRequestError(resp.status, detail, refusal);
        }

        const data = await resp.json();
        if (!data.audio_base64) return null;

        // Persist the audio against the message it was enqueued for.
        if (isKnownMessageId(messageId)) {
            uploadAudio(currentChatRoom, messageId, data.audio_base64, "audio/wav")
                .then(result => {
                    if (result && result.filename) {
                        // Inject a playback button into the live chat bubble
                        const btn = addAudioButtonToAssistantMessage(messageId, result.filename);
                        // R1 illuminator bookkeeping (spec): the button IS
                        // this sentence's ordinal — injected here, in fetch
                        // order, which is sentence order. noteLiveAudioButton()
                        // lights it at once if its sentence is playing now.
                        if (btn) noteLiveAudioButton(messageId, btn);
                    }
                })
                .catch(err => console.warn("Failed to persist TTS audio:", err));
        } else {
            // Should not happen with the current protocol (the "start" event
            // always carries a message_id). Warn loudly so a server/frontend
            // version mismatch is visible instead of silently dropping audio.
            console.warn("fetchTTS: no message ID available; audio will play but not be persisted");
        }

        // Decode base64 to ArrayBuffer for playback
        const binary = atob(data.audio_base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }

        // Initialize AudioContext lazily (requires user gesture, which we have from the chat flow)
        if (!audioCtx) {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }

        return await audioCtx.decodeAudioData(bytes.buffer);
    } finally {
        // Settle or abort, the registry stops tracking this fetch — a
        // settled controller must never be abortable by a later stop.
        if (controller) ttsFetchAborts.delete(controller);
    }
}

/**
 * Play a decoded AudioBuffer on a fresh BufferSource — the single shared
 * Web Audio source-construction path. The TTS playback queues resolve a
 * promise when playback ends; chat.js' persisted-audio playback passes an
 * onEnd callback (to clear the speaking highlight) instead of duplicating
 * the source setup.
 *
 * @param {AudioBuffer} buffer - Decoded audio to play.
 * @param {Function} [onEnd] - Called when playback ends (source.onended),
 *     before the returned promise resolves.
 * @returns {Promise} Resolves when playback ends.
 */
function playAudioSource(buffer, onEnd) {
    return new Promise((resolve) => {
        const source = audioCtx.createBufferSource();
        source.buffer = buffer;
        source.connect(audioCtx.destination);
        source.onended = () => {
            // Natural end and a stop() both land here: the set cleanup is
            // idempotent, and the button state is re-derived from the set.
            activeAudioSources.delete(source);
            if (lastAudioSource === source) lastAudioSource = null;
            updateStopButtonUI();
            if (onEnd) onEnd();
            resolve();
        };
        source.start();
        activeAudioSources.add(source);
        lastAudioSource = source;
        updateStopButtonUI();
    });
}

