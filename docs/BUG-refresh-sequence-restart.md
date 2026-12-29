# BUG: Playback restarts at the first item after page refresh (selection ignored)

**Reported by:** Captain, 2026-12-28/29, testing on :8001 (build `9c86a84`), verbatim:

> "If I refresh the page no matter where I select the play audio bubbles it always starts
> back at the first one for the persona that is talking. And even if I let it play through
> it's still only goes back to the beginning."

> Standing note (applies to ANY web page work): "Remember that the following mechanism
> could create a problem and should be investigated when working on any web page — page
> refresh." → the refresh / state-rebuild mechanism is a FIRST-CLASS investigation target.

**Captain's expectation:** clicking any play-audio bubble must start playback from the
SELECTED bubble/position — consistently before AND after a page refresh, and after a
sequence has played through. The selection must never be silently ignored.

## Verified code anchors (base `9c86a84`)

- `static/tts.js:627` `requestAudioPlayback(playBtn, roomName, filename, row)` — entry
  point for EVERY replay click (wired in chat.js).
  - `:628` guard: BOTH `playbackRestartFullSequence` and `playbackResumeFromSelection`
    OFF → `playPersistedAudio` (single-item replay of the clicked file).
  - Either ON → `startSequenceFromClick`.
- `static/tts.js:642` `startSequenceFromClick`:
  - `:643-644` `buttons = row.querySelectorAll(".audio-play-btn")`;
    `clickedIndex = buttons.indexOf(playBtn)`.
  - `:660` `const startIndex = playbackResumeFromSelection ? clickedIndex : 0;`
    ← PRIME SUSPECT: with restart_full_sequence ON / resume_from_selection OFF, every
    click starts at 0 regardless of which bubble was selected.
  - `:668-672` `tr.items = buttons.map(...)` — sequence scope = the clicked ROW's audio
    buttons in DOM order.
  - `:655-659` comment documents merged R5/R6 precedence (Track A design decision 3;
    spec V6): selection wins when both ON; restart_full_sequence ALONE → FULL sequence
    from its first item.
- Settings plumbing: `static/state.js:70-75` (flags default false, "applied at page
  load"), `static/app.js:65` (`data.playback.resume_from_selection === true`),
  `static/gen-settings.js:76/141/169` (checkbox ↔ save ↔ in-memory).
- Live vs persisted rows: `static/chat.js:754+` (persisted history render), `:793/:855`
  (persisted audio buttons), `:978/:1011` (live bubble buttons).
- Feature spec: `docs/spec-play-playback-comprehensive.md` (R5/R6 semantics).

## Spec-vs-expectation tension (adjudicate explicitly)

Captain's ORIGINAL requirement text for the two settings:
- R5 restart_full_sequence: "restart of the full playthrough sequence after the audio has
  stopped — this will allow for the ability to **start over again when they select a
  bubble** … this will also **override the current paused playthrough to start where the
  user has selected** and cancel the playback of the other that's currently playing."
- R6 resume_from_selection: "**Stop playing and restart playback from where I select.**
  This will allow the user to go anywhere in the session to select where it is they'd
  like to pick up the conversation to start from again."

Both requirement texts say START WHERE THE USER SELECTED. The implemented R5-alone path
(start at 0) may therefore be a mis-implementation of the Captain's intent, not a spec
conform. Determine regression-vs-gap with evidence and state the verdict in REPORT.md.

## Investigation directives

1. **Establish the live settings state**: find the config file the running :8001 service
   actually uses (trace `app/config.py` path resolution + the service's cwd/env), read the
   `playback` section, and record which combination the Captain was testing with.
2. **Reproduce before fixing**: refresh the page → click different bubbles → record the
   start position each time; compare against a live-session (no-refresh) click. Document
   observed vs expected for each settings combination.
3. **Audit the refresh rebuild** (the Captain's named mechanism): do persisted rows wire
   click handlers identically to live rows? Is `.audio-play-btn` DOM order stable after a
   re-render? Does `clickedIndex` resolve correctly on persisted rows (the `-1` fallback
   at `:645` silently degrades to single-item replay — when does that fire)? Do the
   settings flags reload correctly at page load (`app.js:65`)?
4. **Audit sibling refresh-fragility** in the playback feature: illuminator state,
   sequence navigation state, transport UI — anything else that resets or misbehaves
   across a refresh.
5. **Verdict**: regression vs spec gap, with file:line evidence, in REPORT.md.

## Acceptance criteria

- **AC1** After a page refresh, clicking any play-audio bubble starts playback from that
  bubble's selected position — never silently from the first item of the sequence.
- **AC2** Same behavior in a live session (no refresh) — no regression.
- **AC3** After a sequence plays through to its end, clicking any bubble starts from that
  bubble (not the beginning).
- **AC4** R5/R6 keep coherent, documented semantics; the spec-vs-expectation resolution is
  written in REPORT.md. If a settings combination legitimately means "restart the full
  sequence", the click experience must still honor the selection by default and the
  settings documentation must state exactly what each combination does.
- **AC5** Stop-button invariance (R7): vanilla stop behavior unchanged.
- **AC6** Test coverage: new/updated Node tests for the persisted-row click path,
  `clickedIndex` computation, and settings-combination matrix (follow the
  `tests/test_playback_state.js` harness pattern). Suite tails ≥ baseline:
  pytest ≥ 1153 passed; Node suites ≥ 15/15 + the new tests green.
- **AC7** (merge gate — Ava): visual QA on :8001 — refresh → click a mid-conversation
  bubble → playback starts at the selection and the illuminator lands on it; screenshots +
  vision_analyze evidence; Captain retests live.

## Constraints

- Do NOT change stop-button behavior; do not break R1–R8 of the feature spec.
- No GitHub pushes (Captain's per-action rule).
- Each track works ONLY in its own worktree; no cross-reading of other tracks.

## Deliverables (per track)

- Commits on the track branch (vs base).
- `REPORT.md` at the worktree root: root cause with file:line evidence, live-settings
  state discovered, reproduction evidence, fix summary, AC1–AC6 checklist, suite tails.
- Clean `git status --porcelain`.