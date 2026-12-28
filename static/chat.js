/**
 * chat.js — Chat messaging: sending, SSE streaming, bubble rendering.
 *
 * Handles the full message lifecycle: user input → POST to server →
 * streaming SSE response → TTS enqueue → bubble rendering.
 * Also handles rendering persisted chat history from disk.
 */

/* ==========================================================================
   Empty state
   ========================================================================== */

function showEmptyState() {
    messagesEl.innerHTML = `
        <div class="empty-state">
            <div>
                <p>No messages yet</p>
                <p class="hint">Say hello to start a conversation!</p>
            </div>
        </div>
    `;
}

/* ==========================================================================
   Persona mention detection
   ========================================================================== */

/**
 * Detect if the user mentioned any persona from the current room by name.
 * Uses case-insensitive word-boundary matching to avoid partial matches
 * (e.g., "Sam" won't trigger "Samuel"). Returns the first matching persona
 * name, or null if none found.
 */
function detectMentionedPersona(text, roomPersonaNames) {
    for (const name of roomPersonaNames) {
        // Escape regex special characters in the name
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        // For multi-word names like "Dr. Smith", allow flexible whitespace
        const flexible = escaped.split(/\s+/).join("\\s+");
        const regex = new RegExp(`\\b${flexible}\\b`, "i");

        if (regex.test(text)) {
            return name;
        }
    }
    return null;
}

/* ==========================================================================
   Who answers
   ========================================================================== */

function getWhoAnswers() {
    const chosen = document.querySelector('input[name="who_answers"]:checked').value;
    if (chosen === "selected") {
        return selectedPersona || "router";
    }
    return chosen;
}

/* ==========================================================================
   Send message
   ========================================================================== */

async function sendMessage() {
    const text = inputEl.value.trim();
    if (!text || isStreaming) return;

    // If the current chat room has no personas, show an error instead of sending
    const roomPersonaNames = roomPersonas[currentChatRoom] || [];
    if (roomPersonaNames.length === 0) {
        appendErrorBubble("No one is here.");
        return;
    }

    // A sent user prompt ends the stop button's mute (docs: "stop does not
    // persist across user prompts"): the reply to THIS message must play,
    // and whatever audio the previous turn left queued resumes. Placed
    // after the guards above so a send that never goes out keeps the mute.
    audioPlaybackStopped = false;
    updateStopButtonUI();
    // R2 binding (docs/spec-play-playback-comprehensive.md): a new user
    // prompt also clears the paused state — the new reply plays normally.
    // Queues are NOT touched: the previous turn's queued audio resuming is
    // the existing mute-clear semantics above.
    clearPlaybackTransport();

    // Auto-select a persona if the user mentioned one by name in their message.
    // This runs before getWhoAnswers() so the "Selected persona" radio is
    // already checked by the time we determine who should respond.
    // Feature can be disabled via settings.yaml: general.persona_name_mentions
    if (personaNameMentionsEnabled) {
        const mentioned = detectMentionedPersona(text, roomPersonaNames);
        if (mentioned) {
            selectedPersona = mentioned;
            highlightSelectedPersona();
            const selectedRadio = document.querySelector('input[name="who_answers"][value="selected"]');
            if (selectedRadio) {
                selectedRadio.checked = true;
                selectedRadio.dispatchEvent(new Event("change", { bubbles: true }));
            }
        }
    }

    // Clear empty state if present
    if (messagesEl.querySelector(".empty-state")) {
        messagesEl.innerHTML = "";
    }

    // Generate a UUID for this user message (used for audio association).
    // If STT already generated one (for audio upload), reuse it.
    if (!isKnownMessageId(pendingUserMessageId)) {
        pendingUserMessageId = generateMessageId();
    }

    // Append user bubble with the message ID
    appendUserBubble(text, pendingUserMessageId);
    inputEl.value = "";
    inputEl.style.height = "auto";

    isStreaming = true;
    sendBtn.disabled = true;

    // Create a placeholder assistant bubble for the first responder
    const who = getWhoAnswers();
    currentAssistantRow = createAssistantBubble(who);
    messagesEl.appendChild(currentAssistantRow);
    scrollToBottom();

    try {
        const resp = await fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                message: text,
                who_answers: who,
                chat_room: currentChatRoom,
                message_id: pendingUserMessageId,
            }),
        });

        if (!resp.ok || !resp.body) {
            handleSSEEvent({ type: "error", message: `Chat request failed (HTTP ${resp.status}).` });
            return;
        }

        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop(); // Keep incomplete line in buffer

            for (const line of lines) {
                if (!line.startsWith("data: ")) continue;
                const json = line.slice(6);
                if (!json.trim()) continue;

                try {
                    const event = JSON.parse(json);
                    handleSSEEvent(event);
                } catch (e) {
                    console.warn("Failed to parse SSE event:", json, e);
                }
            }
        }
    } catch (err) {
        console.error("Chat error:", err);
        handleSSEEvent({ type: "error", message: "Connection failed. Is the LLM server running?" });
    } finally {
        isStreaming = false;
        sendBtn.disabled = false;
        pendingUserMessageId = null;
        inputEl.focus();
    }
}

/* ==========================================================================
   SSE event handling
   ========================================================================== */

function handleSSEEvent(event) {
    switch (event.type) {
        case "start": {
            // If currentAssistantRow already has content, this is a subsequent persona
            // reply — create a fresh bubble instead of reusing the existing one.
            // Tool chips count as content: a persona whose agentic loop produced
            // only tool calls (no text) still "spent" its row, and reusing it
            // would merge those chips into the next persona's bubble.
            const existingBubble = currentAssistantRow && currentAssistantRow.querySelector(".bubble");
            const existingRowSpent = !!(existingBubble && (
                existingBubble.textContent.trim() || currentAssistantRow.querySelector(".tool-chips")
            ));
            if (existingRowSpent) {
                currentAssistantRow = createAssistantBubble(event.persona);
                messagesEl.appendChild(currentAssistantRow);
                scrollToBottom();
            }

            // Adopt the server-issued message ID for this response. Every TTS item
            // enqueued from this point on carries this ID explicitly, so audio is
            // associated with the correct message regardless of when each fetch
            // resolves. (The old approach — clear the global here and backfill on
            // "done" — misattributed audio across turns whenever a fetch resolved
            // before "done", which is the normal timing in streaming mode.)
            currentAssistantMessageId = event.message_id || null;
            if (currentAssistantRow && event.message_id) {
                currentAssistantRow.dataset.messageId = event.message_id;
            }

            // Update the bubble with the actual persona name
            const persona = personas.find(p => p.name === event.persona);
            setupAssistantBubble(currentAssistantRow, persona || { name: event.persona, avatar_color: "#888" });

            // Visual confirmation: update selected persona in sidebar immediately.
            // Only on the FIRST start event — subsequent persona replies should not
            // hijack the user's selection in the sidebar.
            if (!existingRowSpent && event.persona && event.persona !== selectedPersona) {
                selectedPersona = event.persona;
                highlightSelectedPersona();
            }

            // A new reply gets a fresh voice: drop the previous reply's
            // "this engine cannot voice this persona" circuit-breaker.
            // Deliberately OUTSIDE the ttsStreaming guard below: the
            // non-streaming queue records the very same verdicts (see
            // processAudioQueue's verdict branch) and has no other clear site, so
            // while this call lived inside the guard a session with streaming
            // off — the default — only ever added message IDs to
            // ttsBrokenMessageIds and never removed one.
            resetTtsReplyState();

            // Streaming TTS: track persona and reset the sentence accumulator.
            if (ttsStreaming) {
                currentStreamingPersona = event.persona;
                sentenceBuffer = "";
            }
            break;
        }
        case "token": {
            const bubble = currentAssistantRow && currentAssistantRow.querySelector(".bubble");
            if (bubble) {
                bubble.textContent += event.token;
                scrollToBottom();
            }

            // Streaming TTS: accumulate tokens and queue complete sentences immediately
            if (ttsEnabled && ttsStreaming && currentStreamingPersona) {
                const persona = personas.find(p => p.name === currentStreamingPersona);
                if (persona && persona.tts_capable) {
                    accumulateForTTS(event.token, currentStreamingPersona);
                }
            }
            break;
        }
        case "done": {
            // The server persists the reply right before emitting "done",
            // so the row is on disk now — the delete button is safe to use.
            enableDeleteButtonOnRow(currentAssistantRow);

            // The message ID was already adopted on "start" and stamped onto
            // every TTS item at enqueue time, so there is nothing to backfill.
            if (ttsEnabled && event.text) {
                const persona = personas.find(p => p.name === event.persona);
                if (persona && persona.tts_capable) {
                    if (ttsStreaming) {
                        // Flush any remaining partial sentence from the buffer
                        const remaining = sentenceBuffer.trim();
                        if (remaining) {
                            enqueueStreamingTTS(event.persona, remaining);
                        }
                        sentenceBuffer = "";
                        currentStreamingPersona = null;
                    } else {
                        // Non-streaming: enqueue full text at once
                        enqueueTTS(event.persona, event.text);
                    }
                }
            }
            break;
        }
        case "tool_call": {
            addToolCallChip(event);
            break;
        }
        case "error": {
            const bubble = currentAssistantRow && currentAssistantRow.querySelector(".bubble");
            if (bubble) {
                bubble.textContent += `\n\n[Error: ${event.message}]`;
            }
            // The stream ended WITHOUT "done" — on the error path the server
            // never persists the reply, so this row (if it has a message ID)
            // exists only in the DOM. Enable the delete button anyway: a
            // click will 404 on the server and the handler removes the row
            // from view, so display and disk end up in agreement.
            enableDeleteButtonOnRow(currentAssistantRow);
            break;
        }
        case "complete": {
            // Final signal — nothing to do. In-flight audio fetches already
            // carry their own message IDs, and currentAssistantMessageId is
            // simply overwritten by the next "start" event.
            break;
        }
    }
}

/* ==========================================================================
   Bubble creation
   ========================================================================== */

function appendUserBubble(text, messageId) {
    const row = document.createElement("div");
    row.className = "message-row user";
    if (isKnownMessageId(messageId)) {
        row.dataset.messageId = messageId;
    }

    // Wrapper keeps bubble + audio stacked vertically (row-reverse would
    // otherwise place audio to the left of the bubble).
    const wrapper = document.createElement("div");
    wrapper.className = "user-message-content";

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = text;

    wrapper.appendChild(bubble);
    row.appendChild(wrapper);
    addMessageActionButtons(row, messageId);
    messagesEl.appendChild(row);
    scrollToBottom();
}

function createAssistantBubble(whoHint) {
    const row = document.createElement("div");
    row.className = "message-row assistant";

    // Avatar placeholder
    const avatar = document.createElement("div");
    avatar.className = "bubble-avatar";
    avatar.style.backgroundColor = "#555";
    avatar.textContent = "?";

    const content = document.createElement("div");
    content.className = "bubble-content";

    const nameEl = document.createElement("div");
    nameEl.className = "bubble-name";
    nameEl.textContent = "...";

    // Loading indicator
    const loading = document.createElement("div");
    loading.className = "bubble loading-bubble";
    loading.innerHTML = "<span></span><span></span><span></span>";

    content.appendChild(nameEl);
    content.appendChild(loading);
    row.appendChild(avatar);
    row.appendChild(content);

    // Copy + delete buttons from birth, the delete one disabled until the
    // reply is persisted: the server writes the row only at the end of the
    // stream ("done"), so a live delete button mid-stream would have nothing
    // to delete yet. The copy button is live from the start — half a reply
    // is still worth copying.
    // The message ID is not known until the "start" event; the click
    // handler falls back to row.dataset.messageId at click time.
    addMessageActionButtons(row, null, true);

    return row;
}

function setupAssistantBubble(row, persona) {
    const avatar = row.querySelector(".bubble-avatar");
    const nameEl = row.querySelector(".bubble-name");
    const loading = row.querySelector(".loading-bubble");

    // Set avatar
    avatar.style.backgroundColor = persona.avatar_color;
    avatar.textContent = persona.name.charAt(0).toUpperCase();

    // If persona has an avatar image, load it
    const p = personas.find(pp => pp.name === persona.name);
    if (p && p.avatar_image) {
        const img = document.createElement("img");
        img.src = `/api/personas/${encodeURIComponent(p.name)}/avatar`;
        img.alt = p.name;
        img.onerror = () => {
            avatar.innerHTML = p.name.charAt(0).toUpperCase();
        };
        avatar.innerHTML = "";
        avatar.appendChild(img);
    }

    nameEl.textContent = persona.name;

    // Replace loading dots with actual bubble
    if (loading) {
        const bubble = document.createElement("div");
        bubble.className = "bubble";
        bubble.textContent = "";
        loading.replaceWith(bubble);
    }
}

/**
 * Append a non-interactive chip to the active assistant message showing
 * that the persona invoked an MCP tool.
 *
 * The chip row lives in .bubble-content between the name and the bubble —
 * NOT inside the bubble — because streaming tokens append via
 * bubble.textContent, which would destroy any child elements within it.
 *
 * Events only arrive when general.show_tool_calls is enabled (the server
 * suppresses them otherwise), so no client-side gating is needed here.
 */
function addToolCallChip(event) {
    if (!currentAssistantRow) return;
    const content = currentAssistantRow.querySelector(".bubble-content");
    if (!content) return;

    let chipRow = content.querySelector(".tool-chips");
    if (!chipRow) {
        chipRow = document.createElement("div");
        chipRow.className = "tool-chips";
        const bubble = content.querySelector(".bubble");
        content.insertBefore(chipRow, bubble);
    }

    // The server computes this flag (tool error, unknown tool, or
    // unparseable/truncated arguments) — don't re-derive it from prose,
    // a legitimate result may well start with the words "Error: ".
    const failed = event.failed === true;
    const chip = document.createElement("span");
    chip.className = failed ? "tool-chip error" : "tool-chip";
    chip.textContent = `🔧 ${event.tool_name}`;

    // Display-only tooltip: what was called, with what, and what came back
    let argsStr;
    try {
        argsStr = JSON.stringify(event.arguments ?? {});
    } catch (_) {
        argsStr = "[unserializable arguments]";
    }
    if (argsStr.length > 300) argsStr = argsStr.slice(0, 300) + "…";
    let tooltip = `Arguments: ${argsStr}`;
    if (event.result) {
        const result = event.result.length > 300 ? event.result.slice(0, 300) + "…" : event.result;
        tooltip += `\nResult: ${result}`;
    }
    chip.title = tooltip;

    chipRow.appendChild(chip);
    scrollToBottom();
}

function appendErrorBubble(text) {
    const row = document.createElement("div");
    row.className = "message-row assistant";

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.style.color = "#ff6b6b";
    bubble.textContent = text;

    row.appendChild(bubble);
    messagesEl.appendChild(row);
    scrollToBottom();
}

/* ==========================================================================
    Message actions: copy + delete
    ========================================================================== */

/** The copy button's resting glyph, restored after its confirmation. */
const COPY_ICON = "\u{1F4CB}";
/** Confirmation glyphs: the Clipboard API acknowledges a write with nothing. */
const COPIED_ICON = "\u{2705}";
const COPY_FAILED_ICON = "\u{274C}";
/** How long the copy button shows its confirmation before reverting. */
const COPY_FEEDBACK_MS = 1500;

/**
 * Attach the copy and delete buttons to a message row, side by side.
 *
 * Both buttons go into one .message-actions wrapper, appended as the last
 * child of the row's content container (the .user-message-content wrapper
 * for user rows, .bubble-content for persona rows). The wrapper is not
 * decoration: both containers are column flex boxes, so two bare buttons
 * would stack vertically instead of sitting in one row.
 *
 * Creating both in a single call is deliberate. Four render paths build
 * rows, and one call site per button is one forgotten call away from a
 * half-rendered action row.
 *
 * @param {HTMLElement} row - The .message-row element.
 * @param {string|null} messageId - The row's message ID, if known. Live
 *     assistant rows are created before the "start" event issues one, so
 *     this may be null; the click handler then falls back to the
 *     row's data-message-id attribute (read at click time).
 * @param {boolean} [disabled=false] - Start the DELETE button disabled
 *     (live assistant rows: the reply is not persisted until the stream
 *     finishes). The copy button is never disabled — copying half a reply is
 *     harmless, and waiting for the stream would only make it harder to
 *     grab text while it is still scrolling past.
 */
function addMessageActionButtons(row, messageId, disabled = false) {
    const container = row.querySelector(".user-message-content")
        || row.querySelector(".bubble-content");
    if (!container) return;

    const actions = document.createElement("div");
    actions.className = "message-actions";

    const copyBtn = document.createElement("button");
    copyBtn.className = "message-copy-btn";
    setCopyButtonLabel(copyBtn, COPY_ICON, "Copy text");
    copyBtn.addEventListener("click", () => copyMessageText(row, copyBtn));
    actions.appendChild(copyBtn);

    const delBtn = document.createElement("button");
    delBtn.className = "message-delete-btn";
    delBtn.textContent = "\u{1F5D1}"; // trash icon
    delBtn.title = "Delete message";
    delBtn.setAttribute("aria-label", "Delete message");
    delBtn.disabled = disabled;
    delBtn.addEventListener("click", () => deleteMessageFromChat(row, messageId));
    actions.appendChild(delBtn);

    container.appendChild(actions);
}

/**
 * The text a row's copy button should put on the clipboard, or "" when there
 * is nothing worth copying.
 *
 * An assistant row's loading placeholder IS a .bubble (class
 * "bubble loading-bubble"), so a row can have a bubble and still have no
 * text: copying that would replace whatever the user had on their clipboard
 * with an empty string, for no reason at all.
 */
function copyableTextOf(row) {
    const bubble = row.querySelector(".bubble");
    if (!bubble) return "";
    const text = bubble.textContent;
    return text.trim() ? text : "";
}

/**
 * Copy a message row's visible bubble text, then confirm the result on the
 * button.
 *
 * The bubble's textContent is copied verbatim, including the "[Error: ...]"
 * trailer the SSE error path appends to it: that text is on screen, so it
 * is what the user expects to get. The persona name, the tool chips and the
 * audio replay buttons all live outside .bubble, so they are excluded for
 * free (and deliberately: streaming tokens are appended to bubble.textContent
 * itself, which is why nothing else was ever allowed inside it).
 */
async function copyMessageText(row, btn) {
    const text = copyableTextOf(row);
    if (!text) {
        // Nothing there yet (loading placeholder, first token not arrived),
        // or the row was torn down mid-click. Say so rather than click a
        // button that silently does nothing.
        flashCopyButton(btn, false, "Nothing to copy yet");
        return;
    }
    flashCopyButton(btn, await copyTextToClipboard(text));
}

/**
 * Paint the copy button ✅ (copied) or ❌ (nothing landed), then revert.
 *
 * The Clipboard API acknowledges a write with nothing visible, and over
 * plain HTTP it is not even available — without feedback a failed copy is
 * indistinguishable from a successful one.
 *
 * The pending revert timer is stored on the button: clearTimeout() first,
 * because otherwise an older timer wipes a newer confirmation early when
 * the button is clicked twice inside the window.
 *
 * @param {HTMLElement} btn - The copy button.
 * @param {boolean} copied - true when the text reached the clipboard.
 * @param {string} [label] - Override the tooltip/accessible name (used for
 *     "nothing to copy", which is not a clipboard failure).
 */
function flashCopyButton(btn, copied, label) {
    if (!btn) return;
    clearTimeout(btn._copyFlashTimer);
    setCopyButtonLabel(
        btn,
        copied ? COPIED_ICON : COPY_FAILED_ICON,
        label || (copied ? "Copied!" : "Copy failed: no clipboard access in this browser"),
    );
    btn._copyFlashTimer = setTimeout(
        () => setCopyButtonLabel(btn, COPY_ICON, "Copy text"),
        COPY_FEEDBACK_MS,
    );
}

/**
 * Set a copy button's glyph and label together.
 *
 * aria-label is updated as well as title: the button's accessible name comes
 * from aria-label, so a swapped emoji alone would leave a screen reader
 * announcing "Copy text" after a failure.
 */
function setCopyButtonLabel(btn, glyph, label) {
    btn.textContent = glyph;
    btn.title = label;
    btn.setAttribute("aria-label", label);
}

/**
 * Enable the delete button on a row, if it has one.
 * Called when a persona reply's stream has settled (the "done" event, or
 * the "error" event for streams that died before persisting).
 */
function enableDeleteButtonOnRow(row) {
    if (!row) return;
    const btn = row.querySelector(".message-delete-btn");
    if (btn) {
        btn.disabled = false;
    }
}

/**
 * Delete one message: ask the server to remove the persisted row and its
 * audio, then remove the row from the DOM on a definitive answer.
 *
 * 200 — deleted on disk, remove from the DOM.
 * 404 — the row was never persisted (e.g. a reply whose stream errored
 *       before completion, or a user row from a failed request): there is
 *       nothing on disk to clean up, so remove from the DOM as well and
 *       warn; display and disk end up in agreement.
 * anything else — keep the row (the user can retry) and warn.
 *
 * No confirmation dialog: single-user local app, worst case is one
 * recoverable message.
 */
async function deleteMessageFromChat(row, messageId) {
    const btn = row.querySelector(".message-delete-btn");
    const rowMessageId = messageId || row.dataset.messageId;

    // No message ID (e.g. a pre-"start" error placeholder): nothing on disk
    // could ever reference this row, so it is a display-only cleanup.
    if (!isKnownMessageId(rowMessageId)) {
        console.warn("Delete requested for a row without a message ID; removing from view only.");
        row.remove();
        return;
    }

    // Prevent a double-click from firing a second delete while in flight.
    if (btn) {
        btn.disabled = true;
    }

    try {
        const resp = await fetch(
            `/api/persist/message/${encodeURIComponent(currentChatRoom)}/${encodeURIComponent(rowMessageId)}`,
            { method: "DELETE" },
        );
        if (resp.status === 200 || resp.status === 404) {
            if (resp.status === 404) {
                console.warn(
                    `Delete: message ${rowMessageId} is not persisted in room ` +
                    `"${currentChatRoom}"; removing from view only.`,
                );
            }
            row.remove();
        } else {
            console.warn(
                `Delete failed (HTTP ${resp.status}) for message ${rowMessageId} in ` +
                `room "${currentChatRoom}"; the message remains, you can retry.`,
            );
            if (btn) {
                btn.disabled = false;
            }
        }
    } catch (err) {
        console.error("Delete request failed:", err);
        if (btn) {
            btn.disabled = false;
        }
    }
}

/* ==========================================================================
    Speaking highlight
    ========================================================================== */

// Message IDs with audio actively playing, mapped to the number of audio
// sources currently playing that message. A count rather than a boolean:
// two sources for the same message can legitimately overlap (a double-
// clicked play button, or a manual play while the message's live TTS is
// still finishing), and the first source ending must not un-highlight the
// row while the second is still audible.
const speakingMessageIds = new Map(); // messageId -> active source count

/**
 * Brighten the message row while its audio is playing.
 *
 * The row is located by the message ID stamped on it in the "start" event
 * (live rows) or on history load (persisted rows). A no-op when the ID is
  * missing or the row is gone (deleted, or the room was switched away
  * mid-playback — Web Audio keeps playing either way; neither action stops
  * playback by itself, so the highlight simply has nowhere to land).
 *
 * @param {string|null} messageId - The message ID whose row to brighten.
 * @param {boolean} on - true while audio plays, false when it stops.
 */
function setSpeakingHighlight(messageId, on) {
    if (!isKnownMessageId(messageId)) return;
    const row = messagesEl.querySelector(`.message-row[data-message-id="${messageId}"]`);
    if (row) {
        row.classList.toggle("speaking", on);
    }
}

/** Mark one of a message's audio sources as starting playback. */
function beginSpeaking(messageId) {
    if (!isKnownMessageId(messageId)) return;
    const count = (speakingMessageIds.get(messageId) || 0) + 1;
    speakingMessageIds.set(messageId, count);
    if (count === 1) {
        setSpeakingHighlight(messageId, true);
    }
}

/** Mark one of a message's audio sources as finished. */
function endSpeaking(messageId) {
    if (!isKnownMessageId(messageId)) return;
    const count = (speakingMessageIds.get(messageId) || 0) - 1;
    if (count <= 0) {
        speakingMessageIds.delete(messageId);
        setSpeakingHighlight(messageId, false);
    } else {
        speakingMessageIds.set(messageId, count);
    }
}

/* ==========================================================================
    Persisted history rendering
    ========================================================================== */

/**
 * Render persisted chat history into the message panel.
 * Called when loading a room's history from disk.
 */
function renderPersistedHistory(messages, roomName) {
    messagesEl.innerHTML = "";

    if (!messages || messages.length === 0) {
        showEmptyState();
        return;
    }

    for (const msg of messages) {
        if (msg.sender === "USER") {
            appendPersistedUserBubble(msg, roomName);
        } else {
            appendPersistedAssistantBubble(msg, roomName);
        }
    }

    scrollToBottom();
}

function appendPersistedUserBubble(msg, roomName) {
    const row = document.createElement("div");
    row.className = "message-row user";
    if (msg.id) {
        row.dataset.messageId = msg.id;
    }

    // Wrapper keeps bubble + audio stacked vertically.
    const wrapper = document.createElement("div");
    wrapper.className = "user-message-content";

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = msg.text;

    wrapper.appendChild(bubble);

    // Add audio playback buttons if this message has audio files
    if (msg.audio && msg.audio.length > 0) {
        const audioContainer = document.createElement("div");
        audioContainer.className = "message-audio";
        for (const filename of msg.audio) {
            const playBtn = document.createElement("button");
            playBtn.className = "audio-play-btn";
            playBtn.innerHTML = "\u{1F501}"; // play icon
            playBtn.title = "Play audio";
            // Sequence identity (spec R5/R6): the file this button plays,
            // so a sequence click can walk the bubble's buttons in order.
            playBtn.dataset.audioFile = filename;
            playBtn.addEventListener("click", () => requestAudioPlayback(playBtn, roomName, filename, row));
            audioContainer.appendChild(playBtn);
        }
        wrapper.appendChild(audioContainer);
    }

    row.appendChild(wrapper);
    addMessageActionButtons(row, msg.id);
    messagesEl.appendChild(row);
}

function appendPersistedAssistantBubble(msg, roomName) {
    const row = document.createElement("div");
    row.className = "message-row assistant";
    if (msg.id) {
        row.dataset.messageId = msg.id;
    }

    // Find persona info for avatar
    const persona = personas.find(p => p.name === msg.sender);
    const personaData = persona || { name: msg.sender, avatar_color: "#888" };

    // Avatar
    const avatar = document.createElement("div");
    avatar.className = "bubble-avatar";
    avatar.style.backgroundColor = personaData.avatar_color;

    if (persona && persona.avatar_image) {
        const img = document.createElement("img");
        img.src = `/api/personas/${encodeURIComponent(persona.name)}/avatar`;
        img.alt = persona.name;
        img.onerror = () => {
            avatar.innerHTML = persona.name.charAt(0).toUpperCase();
        };
        avatar.appendChild(img);
    } else {
        avatar.textContent = personaData.name.charAt(0).toUpperCase();
    }

    const content = document.createElement("div");
    content.className = "bubble-content";

    const nameEl = document.createElement("div");
    nameEl.className = "bubble-name";
    nameEl.textContent = personaData.name;

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = msg.text;

    // Add audio playback buttons if this message has audio files
    if (msg.audio && msg.audio.length > 0) {
        const audioContainer = document.createElement("div");
        audioContainer.className = "message-audio";
        for (const filename of msg.audio) {
            const playBtn = document.createElement("button");
            playBtn.className = "audio-play-btn";
            playBtn.innerHTML = "\u{1F501}"; // 🔁 play icon
            playBtn.title = "Play audio";
            // Sequence identity (spec R5/R6): the file this button plays.
            playBtn.dataset.audioFile = filename;
            playBtn.addEventListener("click", () => requestAudioPlayback(playBtn, roomName, filename, row));
            audioContainer.appendChild(playBtn);
        }
        content.appendChild(nameEl);
        content.appendChild(bubble);
        content.appendChild(audioContainer);
    } else {
        content.appendChild(nameEl);
        content.appendChild(bubble);
    }

    row.appendChild(avatar);
    row.appendChild(content);
    addMessageActionButtons(row, msg.id);
    messagesEl.appendChild(row);
}

/**
 * Play a persisted audio file using Web Audio API.
 *
 * @param {string} roomName - The chat room the file belongs to.
 * @param {string} filename - The persisted audio filename.
 * @param {HTMLElement} [row] - The message row whose play button was
 *     clicked; when given, the row is brightened for the duration of
 *     playback (see setSpeakingHighlight).
 */
async function playPersistedAudio(roomName, filename, row) {
    // A manual replay click ends the stop button's mute — this very
    // playback is the "user clicked a replay button" the mute yields to,
    // so it must play even though the click happened while muted.
    // Cleared before the (slow) fetch: any audio reaching its playback
    // start while the fetch is in flight resumes as well.
    audioPlaybackStopped = false;
    updateStopButtonUI();
    // R2 (docs/spec-play-playback-comprehensive.md): a replay click lifts
    // any paused state — this playback must be audible, and a frozen
    // context would swallow it. The paused transport's queues are NOT
    // dropped (the mute-clear semantics above resume them); only the
    // transport bookkeeping is cleared.
    clearPlaybackTransport();

    const url = getAudioUrl(roomName, filename);
    const messageId = row ? row.dataset.messageId : null;
    let startedSpeaking = false;
    try {
        const resp = await fetch(url);
        if (!resp.ok) {
            console.warn(`Failed to fetch audio: HTTP ${resp.status}`);
            return;
        }
        const arrayBuffer = await resp.arrayBuffer();

        if (!audioCtx) {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }

        const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);

        if (isKnownMessageId(messageId)) {
            beginSpeaking(messageId);
            startedSpeaking = true;
        }
        // playAudioSource() is the shared source-construction path (tts.js):
        // onEnd clears the highlight when playback finishes. If the promise
        // rejects instead, onended never fires and the catch below does it.
        await playAudioSource(audioBuffer,
            isKnownMessageId(messageId) ? () => endSpeaking(messageId) : undefined);
    } catch (err) {
        // A failure after beginSpeaking() must still clear the highlight —
        // but only then: an earlier failure (fetch/decode) never began one,
        // and an endSpeaking() without a matching beginSpeaking() would
        // underflow a concurrent source's refcount for the same message.
        if (startedSpeaking) {
            endSpeaking(messageId);
        }
        console.error("Failed to play persisted audio:", err);
    }
}

/**
 * Return (creating it on first use) the .message-audio container that holds
 * a row's replay buttons, keeping it above the copy/delete action row.
 *
 * The choice of anchor is the whole point: insertBefore() only accepts a
 * direct child, and the copy/delete buttons live *inside* the .message-actions
 * wrapper — anchoring on the delete button itself throws NotFoundError. Both
 * callers run inside unawaited fetch chains whose catch logs "failed to
 * persist audio", so that exception would surface as replay buttons that
 * simply never appear on live rows, plus a misleading warning (#158).
 *
 * @param {HTMLElement} container - .user-message-content or .bubble-content.
 * @returns {HTMLElement} the row's .message-audio container.
 */
function getAudioContainer(container) {
    let audioContainer = container.querySelector(".message-audio");
    if (!audioContainer) {
        audioContainer = document.createElement("div");
        audioContainer.className = "message-audio";
        // .message-actions is the modern anchor; the bare delete button is
        // kept as a fallback for rows built without an action wrapper.
        const anchor = container.querySelector(".message-actions")
            || container.querySelector(".message-delete-btn");
        if (anchor) {
            container.insertBefore(audioContainer, anchor);
        } else {
            container.appendChild(audioContainer);
        }
    }
    return audioContainer;
}

/**
 * Inject an audio playback button into a live assistant bubble.
 * Called from tts.js after each audio file is persisted.
 *
 * @param {string} messageId - The message ID to locate the bubble by.
 * @param {string} filename - The persisted audio filename.
 */
function addAudioButtonToAssistantMessage(messageId, filename) {
    const row = messagesEl.querySelector(`.message-row.assistant[data-message-id="${messageId}"]`);
    if (!row) {
        console.warn("addAudioButtonToAssistantMessage: no bubble found for message", messageId);
        return null;
    }

    const content = row.querySelector(".bubble-content");
    if (!content) return null;

    const audioContainer = getAudioContainer(content);

    const playBtn = document.createElement("button");
    playBtn.className = "audio-play-btn";
    playBtn.innerHTML = "\u{1F501}"; // play icon
    playBtn.title = "Play audio";
    // Sequence identity (spec R5/R6): the file this button plays.
    playBtn.dataset.audioFile = filename;
    playBtn.addEventListener("click", () => requestAudioPlayback(playBtn, currentChatRoom, filename, row));
    audioContainer.appendChild(playBtn);
    // Returns the button so fetchTTS() can do the R1 illuminator
    // bookkeeping (noteLiveAudioButton) — the bookkeeping lives on the
    // tts.js side, so this file stays loadable without tts.js.
    return playBtn;
}

/**
 * Inject an audio playback button into a live user bubble.
 * Called from stt.js after the recorded audio is persisted.
 * Uses a retry mechanism in case the bubble isn't in the DOM yet.
 *
 * @param {string} messageId - The message ID to locate the bubble by.
 * @param {string} filename - The persisted audio filename.
 */
function addAudioButtonToUserMessage(messageId, filename, retries = 3) {
    const row = messagesEl.querySelector(`.message-row.user[data-message-id="${messageId}"]`);
    if (!row) {
        if (retries > 0) {
            // Bubble not in DOM yet — retry after a short delay.
            setTimeout(() => addAudioButtonToUserMessage(messageId, filename, retries - 1), 150);
        }
        return;
    }

    // User bubbles use a .user-message-content wrapper for proper stacking.
    const wrapper = row.querySelector(".user-message-content");
    if (!wrapper) return;

    const audioContainer = getAudioContainer(wrapper);

    const playBtn = document.createElement("button");
    playBtn.className = "audio-play-btn";
    playBtn.innerHTML = "\u{1F501}"; // play icon
    playBtn.title = "Play audio";
    // Sequence identity (spec R5/R6): the file this button plays.
    playBtn.dataset.audioFile = filename;
    playBtn.addEventListener("click", () => requestAudioPlayback(playBtn, currentChatRoom, filename, row));
    audioContainer.appendChild(playBtn);
}
