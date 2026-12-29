# SPEC — Play & Playback Comprehensive (branch `feature/play-playback-comprehensive`)

Base: `5aa378a` (= `feature/cancel-generation-response-audio` HEAD — the build verified
live on :8001, includes llm-api-key + cancel-TTS-on-stop features).
Test instance: port **8001** (never :8000 — that is the production voice agent).
Spec author: Ava. Date: 2026-12-27. Status: APPROVED FOR DUAL-TRACK IMPLEMENTATION.

---

## 0. Goal

Add comprehensive media controls + visual indicators to the voice speech system:
a per-item "illuminator" for the audio currently playing, pause/play, skip-back/restart,
skip-forward transport buttons in the header row, and two new Chat Behaviour settings
governing sequence restart and resume-from-selection. The existing Stop button
behavior must NOT change.

## 1. Current-state map (verified anchors, base 5aa378a)

**Header row** — `templates/index.html:31-38`: `#btn-new-chat`, then
`#btn-stop-audio` (■ `&#9632;`, class `icon-btn`, `disabled` when no audio playing,
`title`/`aria-label` "Stop audio playback"), then `#btn-tts-toggle` (`#tts-icon`).
`.icon-btn` CSS: `static/style.css:177-180`.

**Stop = mute** — `static/tts.js:44-81`: `updateStopButtonUI()` derives disabled state
from `activeAudioSources.size`; `stopAudioPlayback()` sets `audioPlaybackStopped = true`
(mute, not discard — audio is still fetched/persisted), calls `stopAllAudioSources()`.
A new user prompt clears the mute (`static/chat.js:76-80`); a replay click clears it too
(`static/chat.js:882-889`). With `tts.cancel_generation_on_stop` ON (this base includes
that feature), stop additionally cancels in-flight TTS generation — existing behavior,
must remain intact.

**Playback pipeline (streaming)** — `static/tts.js`: sentences → `ttsRequestQueue` →
`processTTSRequests()` (:412) → `fetchTTS()` (:566, POST /api/tts, persists audio via
`uploadAudio` + injects replay button through `addAudioButtonToAssistantMessage`) →
`audioBufferQueue` → `processAudioBufferQueue()` (:453, plays buffers in order with an
80 ms inter-sentence gap) → `playAudioSource()` (:626, Web Audio `BufferSource`,
tracks `activeAudioSources`, resolves on `onended`). Non-streaming path: `audioQueue` →
`processAudioQueue()` (:95). All playback goes through `playAudioSource`.

**Speaking highlight (row-level, exists today)** — `static/chat.js:690-742`:
`speakingMessageIds` Map (messageId → source count), `beginSpeaking`/`endSpeaking`,
`setSpeakingHighlight` toggles `.speaking` on `.message-row[data-message-id=...]`.
CSS `static/style.css:575-587` (`.message-row.speaking .bubble` uses
`--bubble-ai-speaking` / `--bubble-user-speaking`; both defined for all four themes:
dark :26-27, light :54-55, matrix :71-72, blues :88-89).

**Per-message replay buttons** — `static/chat.js`: persisted history renders a
`.message-audio` container with one `.audio-play-btn` (🔁) per audio file
(user :789-801, assistant :848-861); live rows get buttons injected asynchronously
after persistence (`addAudioButtonToAssistantMessage` :968-986,
`addAudioButtonToUserMessage` :996-1018, `getAudioContainer` :943-959). Click →
`playPersistedAudio(roomName, filename, row)` (:882-927): clears the mute, fetches the
file, plays via `playAudioSource` with `beginSpeaking`/`endSpeaking` around it.
NOTE: today each button plays ONE file; there is no bubble-level sequence concept.

**Settings** — "Chat Behaviour" fieldset: `templates/index.html:416-465`
(legend `Chat Behaviour`, British spelling). Checkbox pattern:
`<label class="settings-checkbox-label"><input id="gsf-..." type="checkbox"><span>...</span></label>`
+ optional `.field-hint`. `static/gen-settings.js` reads/writes the whole settings
object via `GET/PUT /api/settings` (:55, :132). Server side: `app/config.py`,
`app/models.py`, `app/routers/settings.py` — precedent: `tts.cancel_generation_on_stop`
(default OFF) added in this base; follow that exact plumbing pattern.

**Tests** — pytest suites in `tests/` (baseline at 5aa378a: **1142 passed**; record
your own green baseline before changing anything) + Node UI suites
`tests/test_tts_*.js` (baseline **14/14**; e.g. `test_tts_cancel_on_stop.js`,
`test_tts_resilience.js` are the style precedents). `tests/test_docs.py` enforces the
AGENTS.md endpoint/suite tables — add a suite-table row for any new suite
(precedent commit 2fba646). Run: `.venv/bin/python -m pytest -p no:warnings` (create a
venv if the worktree lacks one: `python3 -m venv .venv && .venv/bin/pip install -r
requirements.txt -r requirements-dev.txt`).

## 2. Definitions (binding)

- **Audio item**: one rendered TTS unit — in streaming mode, one sentence = one
  `/api/tts` request = one persisted audio file = one `.audio-play-btn`. Items are
  ordered within a reply.
- **Persona bubble / reply**: one assistant message row (`.message-row.assistant`),
  identified by `data-message-id`. May contain several audio items.
- **Play sequence**: the ordered audio items of ONE persona bubble. The sequence
  belongs to the bubble that is currently active (live-streaming reply, or the bubble
  a replay/selection action targeted). Sequences never span bubbles by default;
  backward navigation clamps at the sequence's first item (Captain's requirement 3),
  forward navigation clamps at its last item.
- **Current item**: the audio item presently playing (or paused) within the active
  sequence, tracked by index.
- **Paused state**: distinct from the mute. Mute = `audioPlaybackStopped` (existing,
  untouched). Paused = NEW state: audio frozen in place, resumable at the same
  position. Implement pause with `audioCtx.suspend()` / `audioCtx.resume()` (Web
  Audio natively freezes and preserves position across the whole graph — the only
  approach that satisfies "pick up right where you left off" without per-source
  offset bookkeeping). An equivalent position-preserving mechanism is acceptable if
  tested.

## 3. Requirements

### R1 — Per-item visual illuminator
While an audio item is playing, the **individual play-audio element for that item**
(the `.audio-play-btn` / its control) must be visibly illuminated — the same visual
language as the text-box speaking highlight (theme accent background/glow), so the
user can see exactly WHICH rendered audio is sounding, not just which row.

- Works for live streaming playback AND persisted replay playback.
- Timing subtlety (verified): replay buttons are injected asynchronously after audio
  is persisted, so during live streaming the button for the sentence being played may
  not exist yet. Requirement: when a button is created for an item that is (or becomes)
  the current item, it must appear already illuminated; when the current item changes
  or playback ends, the previous button's illumination clears. The existing row-level
  `.speaking` highlight remains as-is (it is not replaced).
- While PAUSED, the illuminator stays on the current item (position is preserved —
  the item is still current); see E2 for a paused-variant treatment.
- Must render correctly in all four themes (dark, light, matrix, blues) via CSS
  variables — no hard-coded colors.

### R2 — Pause/play button (left of Stop)
New header button immediately to the LEFT of `#btn-stop-audio`.

- Playing state: shows pause icon (⏸, `&#9208;`); click → audio freezes in place,
  icon flips to play (▶, `&#9654;`), `title`/`aria-label` flip accordingly.
- Paused state: click → playback resumes at the exact paused position (same item,
  same offset; the queue continues from there).
- Disabled when there is nothing playing and nothing paused (mirror the stop
  button's enable/disable discipline).
- Interactions (binding):
  - **Stop while paused**: Stop behaves exactly as vanilla (R7) and additionally
    clears the paused state (after Stop, nothing is paused; a later replay starts
    fresh). Stop never "resumes then stops".
  - **New user prompt while paused**: same semantics as the existing mute — the
    paused state is cleared and the new reply plays normally.
  - **Fetch pipeline during pause**: synthesis/fetch may continue (audio is still
    persisted); only playback is frozen.
  - **Skip/restart while paused**: performs the navigation and REMAINS paused at the
    new position (illuminator updates to the new current item). User resumes with
    the play button. (Design decision; consistent-and-testable beats clever.)
  - Pause is independent of `audioPlaybackStopped`; do not conflate the flags.

### R3 — Skip-back / restart button (⏮, left of Pause/play)
New header button immediately to the LEFT of the R2 button. Icon: ⏮
(`&#9198;`, black double left-pointing triangle with vertical bar).

- **First press**: restart the CURRENT item from its beginning (index unchanged,
  position 0).
- **Second and subsequent presses**: move back one item in the play sequence,
  restarting that item from its beginning; each press keeps going further back.
- **Clamp**: navigation stops at the FIRST audio item of the current persona bubble
  (the sequence head). At the head, further presses restart the first item
  (idempotent, no error, no wrap-around).
- Disabled when no sequence is active (nothing playing, nothing paused, no
  selectable sequence).
- Must operate on the ACTIVE sequence (live-streaming reply or selection-targeted
  bubble — see R5/R6).

### R4 — Skip-forward button (⏭)
New header button: skip to the NEXT item in the play sequence
(icon: ⏭, `&#9197;`, black double right-pointing triangle with vertical bar).

- Click → current item stops mid-play, next item begins from its start; illuminator
  follows. At the sequence tail: clamp (idempotent no-op or disabled — track's
  choice, must be consistent and tested; no wrap, no cross-bubble jump).
- Disabled when no sequence is active.
- **Placement (design decision, Captain did not specify)**: immediately to the RIGHT
  of `#btn-stop-audio`, i.e. final header order left→right:
  `[⏮ skip-back] [⏸/▶ pause-play] [■ stop] [⏭ skip-forward] [🔊 TTS toggle]`.
  If a track finds a cleaner arrangement that keeps the Captain's three fixed
  relationships (skip-back left of pause, pause left of stop), it may propose
  otherwise in REPORT.md — the merge decides.

### R5 — Setting: restart full playthrough sequence
New checkbox in the **Chat Behaviour** fieldset (suggested id
`gsf-playback-restart-full-sequence`, server key `playback.restart_full_sequence`,
default **OFF**, persisted via the existing `/api/settings` plumbing — follow the
`tts.cancel_generation_on_stop` precedent exactly: config.py + models.py +
settings.py + gen-settings.js + index.html).

Behavior when ON (Captain's wording, binding):
- After the audio has stopped, selecting a bubble allows starting the FULL
  playthrough sequence over again — i.e. selecting a bubble's play control starts
  the sequence (all of that bubble's audio items, in order) rather than a single item.
- Selecting a bubble OVERRIDES the current paused playthrough: playback of the other
  (paused or playing) sequence is CANCELLED and the newly selected sequence starts
  from the user's selection point.

Behavior when OFF: existing single-item replay semantics remain exactly as today.

### R6 — Setting: stop playing and restart from where I select
New checkbox in the **Chat Behaviour** fieldset (suggested id
`gsf-playback-resume-from-selection`, server key `playback.resume_from_selection`,
default **OFF**, same plumbing).

Behavior when ON (Captain's wording, binding):
- The user can go anywhere in the session and SELECT where they would like playback
  to pick up the conversation from again: clicking a bubble (its play control) stops
  whatever is playing and restarts playback from the selected point (that bubble's
  audio, from the selected item forward through the sequence).
- **Scope limit (binding)**: this selection behavior is limited to the chat window
  (room) in which the user is clicking. A selection in one chat window must never
  affect playback state in another window/room.

When OFF: no selection-triggered restart behavior; nothing else changes.

### R7 — Stop button invariance (regression guard)
The vanilla Stop button behavior is UNCHANGED: it always stops playback wherever the
current audio is playing from (mute semantics, queue draining, disabled-state
discipline, cancel_generation_on_stop interaction — all exactly as on base 5aa378a).
Every new feature must interoperate with Stop per R2's interaction rules, never
modify its semantics. Existing stop/TTS-cancel tests must stay green untouched.

### R8 — Styling & accessibility
- All new header buttons use the same `icon-btn` class and header styling as the stop
  button; consistent size/spacing/hover/active states; correct in all four themes.
- Every button carries `title` + `aria-label` (pattern: the stop button's).
- Disabled states must be visually obvious (existing `.icon-btn`/button disabled
  styling).
- No layout shift or wrapping of the header row at default window sizes.

## 4. Suggested enhancements (Ava's input — tracks MAY implement; merge decides)

- **E1 — Position tooltip**: `title` on skip-back/skip-forward/pause showing progress
  within the sequence, e.g. "Sentence 3 of 7" (live-updating). Cheap, high clarity.
- **E2 — Paused visual variant**: while paused, render the illuminator in a distinct
  paused treatment (e.g. dimmed/pulsing accent) so "paused" is never confused with
  "stopped" or "still playing".
- **E3 — Auto-scroll on navigation**: when skip-back/forward (or a selection) makes an
  item current that is scrolled out of view, scroll its bubble into view.
- **E4 — Accessibility announcement**: `aria-live="polite"` region announcing
  sequence changes ("Playing sentence 3 of 7", "Paused") — optional, low priority.
- **E5 — State-model hygiene**: regardless of enhancements, the implementation MUST
  keep a single coherent playback state object (sequence, index, phase:
  idle|playing|paused, position) instead of scattered booleans, so R2–R6 interactions
  stay testable. (This is a requirement in spirit, listed here so both tracks see it.)

## 5. Out of scope (both tracks)

- NO git push, NO remotes, NO GitHub operations (Captain's authority, standing rule).
- Do NOT touch the :8000 production instance or its files.
- Do NOT change Stop semantics (R7), the streaming fetch pipeline's persistence
  behavior, or the row-level `.speaking` highlight.
- Do NOT reformat/rename unrelated code; keep diffs surgical.
- Do NOT read or copy the other track's worktree/branch — independence is the point.
- No new server endpoints are expected; settings plumbing only (unless a track
  justifies otherwise in REPORT.md).

## 6. Evidence gates (mandatory — card completion is INVALID without these)

Lesson from the 2026-12-26 void-completion incident: every claim needs artifacts.

1. Work ONLY in your assigned worktree (paths on your card). No clones. The kanban
   scratch workspace is NOT the work location.
2. Record a green baseline BEFORE changes (pytest count + Node suite count) and paste
   it in REPORT.md.
3. Before completing the card, ALL of:
   - `git log --oneline <base>..HEAD` in the worktree is NON-EMPTY (paste output).
   - `git status --porcelain` is clean or contains only committed files (paste).
   - `REPORT.md` exists at the worktree root and is committed (paste `ls -la` + `wc -l`).
   - Full suites re-run at final HEAD: pytest + Node, with output tails pasted
     (counts must be ≥ baseline; new tests added for new behavior).
4. Post a card comment with artifact paths (worktree, branch, REPORT.md, suites),
   then `hermes kanban complete <card-id> --summary "<what was done + verification>"`.
5. A completion summary without the above evidence is INVALID. If the model server
   rejects/errors mid-run, the work is incomplete — do NOT claim delivery.

## 7. Deliverables per track

1. Code committed incrementally on your track branch in your worktree.
2. `REPORT.md` at worktree root: per-requirement (R1–R8) what you did + design
   decisions + `git diff --stat` vs base + baseline/final test evidence + known gaps
   + any proposed deviation from R4 placement or §2 definitions.
3. New/updated tests: Node suite(s) for the playback state machine + illuminator +
   settings gating; pytest for settings plumbing; AGENTS.md suite-table row.
4. Card comment + `hermes kanban complete`.

## 8. Visual QA gate (Ava executes at merge — delivery blocker)

The merged build is NOT deliverable until visually verified on a :8001 test instance
(own venv, code files only, production untouched), per the visual-qa-protocol skill:
dev server up, every flow clicked through via browser, screenshot every significant
state, each shot analyzed (assert expected state, not just capture), defects fixed
and re-shot until confirmed. Checklist:

- **V1** Header shows ⏮ ⏸/▶ ■ ⏭ in the specified order, same style as Stop, in all
  four themes (screenshot each theme).
- **V2** Illuminator: playing item's play-audio element visibly illuminated; clears
  correctly on end/switch; row `.speaking` highlight still works; correct in all
  themes; appears pre-lit when a button is injected for the current item.
- **V3** Pause: audio freezes mid-sentence; icon flips; resume continues at the same
  position (verified by listening/timestamps); stop-while-paused resets to vanilla
  stop; new prompt while paused plays normally.
- **V4** Skip-back: press 1 restarts current item; press 2 goes to previous item;
  repeated presses clamp at the first item of the persona bubble.
- **V5** Skip-forward: advances items; clamps at sequence tail; illuminator follows.
- **V6** Settings: both checkboxes present in Chat Behaviour, default OFF, persist
  across server restart/reload; S1 ON → bubble selection restarts full sequence and
  overrides a paused playthrough; S2 ON → select-anywhere resume works and is
  limited to the clicked chat window.
- **V7** Stop invariance: stop still mutes at the current position; cancel-on-stop
  setting still works; no regressions in TTS toggle, replay buttons, streaming.
- **V8** Suites green at merged HEAD (pytest + Node, evidence tails).
- **V9** Evidence pack (screenshots + analysis + suite tails) delivered to the
  desktop chat before the Captain tests.

## 9. O'Brien scoping addendum (small-context discipline)

Work in explicit small chunks, one commit per chunk; targeted reads (grep -n the
symbol, read ~50 lines around it) — never whole large files. Suggested chunking:
(1) settings plumbing + pytest → commit; (2) playback state model + pause/resume →
commit; (3) sequence navigation (skip-back/forward/restart) → commit; (4) illuminator
+ CSS → commit; (5) header buttons + wiring → commit; (6) Node suites + REPORT.md →
commit. Write REPORT.md incrementally after each chunk. If a command fails twice with
identical output, change approach — do not re-run it.