/**
 * gen-settings.js — General Settings modal: load and persist app-level config.
 *
 * Handles max_persona_replies and persona_name_mentions through the general
 * settings overlay. Reads/writes via the existing /api/settings endpoint.
 */

/* ==========================================================================
   Constants
   ========================================================================== */

// Upper bound for Max Persona Replies. The server enforces the same value
// (MAX_PERSONA_REPLIES in app/config.py) — keep the two in sync; the
// max= attribute and (1–12) hint in templates/index.html carry it too.
const MAX_PERSONA_REPLIES = 12;

/* ==========================================================================
   Event listeners
   ========================================================================== */

document.getElementById("btn-gen-settings").addEventListener("click", openGenSettings);
document.getElementById("gen-settings-btn-close").addEventListener("click", closeGenSettings);
document.getElementById("gen-settings-btn-cancel").addEventListener("click", closeGenSettings);
genSettingsForm.addEventListener("submit", submitGenSettings);

// Close on a genuine backdrop click (press + release on the backdrop,
// see installBackdropClose() in utils.js).
installBackdropClose(genSettingsOverlay, closeGenSettings);

/* ==========================================================================
   Modal lifecycle
   ========================================================================== */

async function openGenSettings() {
    genSettingsOverlay.classList.remove("hidden");
    genSettingsError.classList.add("hidden");

    const saveBtn = document.getElementById("gen-settings-btn-save");
    saveBtn.disabled = true;

    const ok = await loadGenSettingsIntoForm();
    saveBtn.disabled = !ok;
}

function closeGenSettings() {
    genSettingsOverlay.classList.add("hidden");
}

/* ==========================================================================
   Form population
   ========================================================================== */

async function loadGenSettingsIntoForm() {
    try {
        const resp = await fetch("/api/settings");
        if (!resp.ok) {
            showGenSettingsError(`Failed to load settings (HTTP ${resp.status}).`);
            return false;
        }
        const data = await resp.json();
        gsfMaxPersonaReplies.value = data.general.max_persona_replies ?? 1;
        gsfPersonaNameMentions.checked = data.general.persona_name_mentions ?? true;
        gsfMaxTurnsForContext.value = data.general.max_turns_for_context ?? 6;
        gsfShowToolCalls.checked = data.general.show_tool_calls ?? true;
        gsfEnablePersonaMemories.checked = data.general.enable_persona_memories ?? true;
        gsfGlobalSystemPrompt.value = data.general.global_system_prompt ?? "";
        // A value the stylesheet has no rule for (older server, hand-edited
        // yaml) must not leave the select showing nothing — or, worse, save
        // that garbage straight back to settings.yaml.
        gsfAvatarSize.value = normalizeAvatarSize(data.general.avatar_size);
        // Playback transport settings (docs/spec-play-playback-comprehensive.md,
        // R5/R6). An older server without the section leaves both unchecked
        // — the pre-feature behaviour.
        const playback = data.playback || {};
        gsfPlaybackRestartFullSequence.checked = playback.restart_full_sequence === true;
        gsfPlaybackResumeFromSelection.checked = playback.resume_from_selection === true;
        return true;
    } catch (err) {
        console.error("Failed to load settings:", err);
        showGenSettingsError("Failed to load settings. Is the server running?");
        return false;
    }
}

function showGenSettingsError(msg) {
    genSettingsError.textContent = msg;
    genSettingsError.classList.remove("hidden");
}

/* ==========================================================================
   Form submission
   ========================================================================== */

async function submitGenSettings(e) {
    e.preventDefault();
    genSettingsError.classList.add("hidden");

    const maxReplies = parseInt(gsfMaxPersonaReplies.value, 10);
    if (isNaN(maxReplies) || maxReplies < 1 || maxReplies > MAX_PERSONA_REPLIES) {
        return showGenSettingsError(`Max Persona Replies must be between 1 and ${MAX_PERSONA_REPLIES}.`);
    }

    const maxTurns = parseInt(gsfMaxTurnsForContext.value, 10);
    if (isNaN(maxTurns) || maxTurns < 1 || maxTurns > 50) {
        return showGenSettingsError("Max Turns for Context must be between 1 and 50.");
    }

    // Fetch current full settings so we can patch only the general section
    let current;
    try {
        const resp = await fetch("/api/settings");
        if (!resp.ok) return showGenSettingsError(`Failed to load current settings (HTTP ${resp.status}).`);
        current = await resp.json();
    } catch (err) {
        return showGenSettingsError("Failed to load current settings.");
    }

    const payload = {
        ...current,
        // Restore null seed as 0 (API contract: 0 means no seed)
        tts: { ...current.tts, base_url: current.tts.base_url ?? "", seed: current.tts.seed ?? 0 },
        stt: { ...current.stt, base_url: current.stt.base_url ?? "" },
        general: {
            persona_name_mentions: gsfPersonaNameMentions.checked,
            max_persona_replies: maxReplies,
            max_turns_for_context: maxTurns,
            show_tool_calls: gsfShowToolCalls.checked,
            enable_persona_memories: gsfEnablePersonaMemories.checked,
            // Always sent (even blank): the general section is a partial
            // update, so an omitted field would keep the old value and a
            // cleared textarea could never actually clear the prompt.
            global_system_prompt: gsfGlobalSystemPrompt.value,
            avatar_size: normalizeAvatarSize(gsfAvatarSize.value),
        },
        // Playback transport settings (docs/spec-play-playback-comprehensive.md,
        // R5/R6): always sent, carrying both checkboxes — the server treats an
        // ABSENT playback section as "keep current", so sending it explicitly
        // is what makes unchecking a box actually persist.
        playback: {
            restart_full_sequence: gsfPlaybackRestartFullSequence.checked,
            resume_from_selection: gsfPlaybackResumeFromSelection.checked,
        },
    };

    try {
        const resp = await fetch("/api/settings", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        });

        if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            return showGenSettingsError(extractApiErrorMessage(err, resp.status));
        }

        // Sync in-memory state (forgetting one of these lets the next
        // settings save from another dialog persist a stale value)
        personaNameMentionsEnabled = gsfPersonaNameMentions.checked;
        maxPersonaReplies = maxReplies;
        maxTurnsForContext = maxTurns;
        // The size repaints live — no reload, and persisted history renders
        // with it too, because the stylesheet reads the body attribute.
        avatarSize = applyAvatarSize(gsfAvatarSize.value);
        // Playback flags: re-applied from what was just saved, same rule as
        // the other in-memory settings (forgetting one lets the next save
        // from another dialog persist a stale value).
        playbackRestartFullSequence = gsfPlaybackRestartFullSequence.checked;
        playbackResumeFromSelection = gsfPlaybackResumeFromSelection.checked;

        closeGenSettings();
    } catch (err) {
        console.error("Failed to save settings:", err);
        showGenSettingsError("Request failed. Is the server running?");
    }
}
