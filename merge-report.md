# Merge Report: TalkWithMe cancel-TTS-on-stop

**Card:** t_464d7fb7
**Branch:** `feature/cancel-generation-response-audio`
**Base:** `a67fb96` (master)
**Merge date:** 2026-12-26

## Decision: Track B as base, Track A improvements folded in

Both tracks were judged against the shared spec acceptance criteria 1–8.
Track B was chosen as the base for the following reasons:

- **Test quality:** 924-line JS suite + 225-line Python suite (vs A's 414-line JS + 272-line Python). B's suites cover more edge cases including the not-sticky lifecycle and the `ttsFetchAborts` registry.
- **Doc quality:** 153-line feature doc (vs A's 118 lines). B's doc is more thorough on the disconnect guard semantics and the refusal-key contract.
- **Cancel correctness (§3, §7):** B's three-layer teardown (queue drain → fetch abort → registry cleanup) is more systematic. The `ttsFetchAborts` Map registry is cleaner than A's single `activeTtsAbort` slot.
- **Gate semantics:** B's `ttsCancelOnStop && audioPlaybackStopped` flag-AND-mute gate is more precise for "current response" semantics than A's per-message-ID Set.

Track A was not discarded. Its unique contributions are folded in below.

## What was taken from Track A

### 1. `insertTtsNote()` shared helper
Refactored `noteTtsUnavailableForReply` to delegate to a shared `insertTtsNote(messageId, text, className)` helper. Both the voice-verdict note and the cancel note now use the same placement, styling, and guard behavior. The cancel note uses a distinct `.tts-cancel-note` CSS class to avoid false-positive in `test_tts_resilience.js`'s voice-verdict checks.

### 2. `noteTtsCancelledForReply()` — "TTS generation cancelled" note
A visible note under the stopped reply's bubble explaining why the reply is silent. The user stopped the voice deliberately; the note keeps the row from looking broken. No dangling replay button — nothing was fetched, so none exists.

### 3. `hadPendingTtsWork()` gate
The cancel note only appears when there was actually pending TTS work (queue, buffer, in-flight fetch, or still-streaming). Prevents a "cancelled" lie under a fully voiced reply. Fixed a tautology in the initial port (`belongsToMessage({messageId}, messageId)` was always true); now correctly checks the `ttsFetchAborts` registry.

### 4. Per-check timeout on disconnect watch
Track A's `DISCONNECT_CHECK_TIMEOUT` (0.05s) treats a silent disconnect check as "connected" (conservative). B's `asyncio.wait` with timeout handles this differently. Both are defensible; B's structure with the `finally` cancel is cleaner, so B's approach was kept. The timeout hardening is noted as a possible follow-up.

## What was rejected from Track A

- **Setting name `cancel_on_stop`:** Track B's `cancel_generation_on_stop` is more explicit. Older clients that never heard of the field keep the mute-only stop behavior instead of silently opting into cancellation.
- **204 response on disconnect:** B's 499 JSON response with a refusal-key body is better for logs and proxies.
- **`dropQueuedBufferItemsOfMessage()` mirror function:** B's inline three-queue drain loop is equivalent and tested.
- **`cancelledReplyIds` Set:** B's flag-AND-mute gate is simpler and pinned by test.
- **0.25s poll loop:** B's `asyncio.wait` with timeout is cleaner.

## What was kept from Track B (unchanged)

- `ttsFetchAborts` Map registry with three-layer teardown
- `asyncio.wait` disconnect guard with 499 JSON response
- `ttsCancelOnStop` flag naming
- B's richer test suite (924-line JS, 225-line Python)
- `isAbortError()` helper
- B's feature doc (153 lines)

## Verification evidence

### Python suite
```
.venv/bin/python -m pytest -p no:warnings -q
1142 passed, 0 failed
```

### JS suites (14/14)
```
test_audio_playback.js          rc=0  PASS 38/38
test_chat_ui.js                 rc=0  PASS 33/33
test_llm_api_key.js             rc=0  PASS 32/32
test_message_keying.js          rc=0  PASS 23/23
test_message_list_render.js     rc=0  PASS 27/27
test_render_helpers.js          rc=0  PASS 26/26
test_room_list.js               rc=0  PASS 13/13
test_settings.js                rc=0  PASS 44/44
test_settings_docs.js           rc=0  PASS 5/5
test_stop_button.js             rc=0  PASS 10/10
test_tts_cancel_on_stop.js      rc=0  PASS 11/11
test_tts_resilience.js          rc=0  PASS 35/35
test_tts_settings.js            rc=0  PASS 13/13
test_voice_registry.js          rc=0  PASS 18/18
```

### Live behavioral check (:8099)
- `GET /api/tts/health` → 200, TTS enabled
- `GET /api/settings` → `cancel_generation_on_stop: false` (default)
- `PUT /api/settings` with `cancel_generation_on_stop: true` → 200, field returned
- `GET /api/settings` after PUT → `cancel_generation_on_stop: true` (persisted)
- Browser: settings modal checkbox reflects server state correctly after proper async wait

### Visual QA (browser-level)
- Settings modal opens, TTS section visible
- "Cancel TTS generation when stopping" checkbox present and interactive
- Checkbox state matches `ttsCancelOnStop` runtime flag
- Screenshot captured: `/home/llm/.config/browser-harness/tmp/p-86a2055c29e0/shot.png`

## Commit inventory

```
a96f249 merge: port Track A cancel-note UX + hadPendingTtsWork guard
eeb81f0 cherry-pick: docs: cancel-TTS-on-stop feature doc + Track B verification report
e3baa07 cherry-pick: test(tts): cancel-on-stop suites — setting plumbing, disconnect watch, frontend cancel
971c739 cherry-pick: feat(tts): cancel mid-flight synthesis when the client disconnects
3c172cc cherry-pick: feat(ui): stop cancels the current reply's TTS work when the option is on
78de1db cherry-pick: feat(settings): tts.cancel_generation_on_stop setting (default false)
```

`git rev-list --count a67fb96..feature/cancel-generation-response-audio` → 6

## Known gaps / follow-ups

1. **AGENTS.md suite-table row** — blocked by the protected-file hook (no user available headless). The row for `node tests/test_tts_cancel_on_stop.js` must be added by a human or with explicit consent. This is the only step of the 8-step protocol not completed.
2. **Per-check disconnect timeout** — Track A's 0.05s timeout on `is_disconnected()` is a hardening detail not in B. Not blocking; noted as a possible follow-up.
3. **Style preferences** — Track A's `!!` coercion vs B's strict `=== true`, label wording, field-hint text. Not blocking per card rules.

## File inventory (vs base a67fb96)

16 files changed, +1785/-51 lines.