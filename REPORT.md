# REPORT — TalkWithMe Refresh-Restart Bug Fix (MERGED deliverable)

Branch: `feature/play-playback-comprehensive` · Worktree:
`/home/llm/Program development projects/talkwithme-playback/merge`
Base: `860d9a4` (bug spec) · Merge commits: `46f028f` (fix + docs) + `3016448` (tests)
Spec: `docs/BUG-refresh-sequence-restart.md` · Feature spec: `docs/spec-play-playback-comprehensive.md` (R5/R6)

Supersedes the wave-1 Play & Playback REPORT.md (Captain-verified 2026-12-28); the
previous report remains in git history at `860d9a4` and earlier.

## Authorship (dual-track standard — both sign-offs)

| Track | Card | Author | Branch head | Contribution |
|-------|------|--------|-------------|--------------|
| C | t_f4d326fb | **Data** | `c756470` | Root cause + one-line fix; `dispatchEvent`/`Event` harness infra; `chat.js` 4-site wiring source-contract test |
| D | t_794aac29 | **O'Brien** | `d886638` | Root cause + identical one-line fix (independent); settings-combination 4-cell repro matrix; `clickedIndex` position tests; config-resolution trace; refresh-rebuild audit; R5 field hint (`templates/index.html`); `docs/testing.md` + `docs/README.md` reachability fix |

**Sign-off: Data (Track C) + O'Brien (Track D)** — both tracks independently traced the
same root cause and applied the same fix; convergence recorded below. This merged
deliverable carries both authors' sign-off per the dual-track standard.

## Root cause (convergent, file:line evidence)

`static/tts.js:660` (pre-fix):

```js
const startIndex = playbackResumeFromSelection ? clickedIndex : 0;
```

When `resume_from_selection` (R6) is false, `clickedIndex` is discarded and every
sequence click starts at item 0 — regardless of which bubble was clicked. The
`clickedIndex` computation itself (~`:644–645`, with a defensive `-1` fallback) was
correct on both persisted-row and live-row paths.

**Verdict (AC4 resolution): spec gap / mis-implementation of intent, NOT a conforming
behaviour and NOT a regression.** The Captain's requirement texts for both R5
("start over again **when they select a bubble**… **start where the user has selected**")
and R6 ("**restart playback from where I select**") say the selection always wins.
Per AC4, the selection is honoured in every settings combination where a sequence
starts; R5/R6 govern sequence **scope**, not the **start point**. Track C stated this
verdict; Track D's matrix and spec reading agree; adopted for the merged deliverable.

## Live settings state discovered

`:8001` service config (traced via `app/config.py:492`/`:501` path resolution + service
cwd): `playback: {restart_full_sequence: true, resume_from_selection: false}` — the
**R5-alone cell**, exactly the combination where the bug fires. Masking fact: prior
merged QA had left BOTH flags ON, which hid the bug (the R6=true path started at
`clickedIndex` correctly). AC7 QA therefore ran against the Captain's live R5-alone
combination, unchanged.

## Reproduction evidence

Track D 4-cell settings-combination matrix (at base, before fix):

| R5 restart_full_sequence | R6 resume_from_selection | Observed (base) | Expected | |
|---|---|---|---|---|
| false | false | single-item | single-item | PASS |
| **true** | **false** | `{"kind":"sequence","startIndex":0,"items":3}` | startIndex = clicked | **FAIL << BUG** |
| false | true | `{"kind":"sequence","startIndex":1,"items":3}` | startIndex = clicked | PASS |
| true | true | `{"kind":"sequence","startIndex":1,"items":3}` | startIndex = clicked | PASS |

Tail: `1 CELL(S) MISMATCH — bug present`; after fix: `ALL CELLS MATCH EXPECTED` (exit 0).

Track C RED repro (pre-fix): `assert.equal(h.get("playbackState.index"), 1)` →
`actual: 0, expected: 1` across the three R5-alone tests.

**Refresh audit (Track D):** persisted-row and live-row click wiring is identical;
`playbackState` correctly resets to idle on reload; `.audio-play-btn` DOM order stable.
The bug is settings-driven, not refresh-specific — "refresh" in the Captain's report is
the context in which he noticed it, not a separate defect.

## Fix

`static/tts.js` — one line, identical in both tracks (convergent):

```js
// before
const startIndex = playbackResumeFromSelection ? clickedIndex : 0;
// after
const startIndex = clickedIndex;
```

Stop-button path (R7) untouched — AC5 invariance preserved (Track D: `test_stop_button.js`
green; mute-lift test green).

## Merge adjudication

- **Track D files taken wholesale** as the broader base: `static/tts.js`,
  `templates/index.html` (R5 field hint), `docs/testing.md` (coverage map),
  `docs/README.md` (plan-list reachability — fixes the base `test_docs.py` failure
  `1 failed, 1152 passed` caused by the unlisted bug-spec doc), `tests/test_playback_state.js`
  (settings-combination matrix + `clickedIndex` position tests).
- **Track C harness layered on top**: `dispatchEvent(evt)` on the fake element + `Event`
  stand-in in the vm sandbox + the dispatched-click test shape; Track C's `chat.js`
  source-contract regex (`requestAudioPlayback\(playBtn, [^)]+, row\)` ≥ 4 wires).
- Split into two logical commits: `46f028f` (fix + docs) and `3016448` (tests).

## AC1–AC7 checklist

- [x] **AC1** After refresh, clicking any play-audio bubble starts from that bubble —
  verified live on :8001 (AC7 clause 1 below) + locked by the settings-combination matrix.
- [x] **AC2** Live-session (no-refresh) behavior identical — AC7 clause 2 + Track D
  (same functions, same wiring; full suites green).
- [x] **AC3** After a sequence plays through, the next click starts at the clicked item —
  verified live (AC7 clause 3: full 4-item playthrough, then re-click started at the
  clicked item) + Track D test (click on item 1 of 3 plays items 1–2, never item 0).
- [x] **AC4** Coherent documented semantics; verdict above; R5 field hint updated;
  `docs/testing.md` + suite header carry the invariant.
- [x] **AC5** Stop invariance (R7): stop path untouched; `test_stop_button.js` green.
- [x] **AC6** Test coverage: settings-combination matrix, `clickedIndex` position tests,
  persisted-row dispatched-click test, 4-site wiring contract; suite tails below.
- [x] **AC7** Merge gate — visual QA on :8001 executed by Ava (evidence below);
  **Captain retest pending** (wave closes only on his CAPTAIN VERIFIED).

## Suite tails (at merged HEAD `3016448`, re-run fresh 2026-12-28)

- pytest: **1153 passed** (≥ 1153 baseline, exit 0, zero failures/errors)
- Node: **15/15 suites passing** (≥ 15/15 baseline)
- `tests/test_playback_state.js`: **41/41** (baseline 37 + 4 new)
- Track gates re-verified pre-merge in both worktrees: pytest 1153 + Node 15/15 each.

## AC7 visual QA evidence (Ava, 2026-12-28/29, :8001, merged code)

Service: `talkwithme-qa8001.service` restarted 22:16:48 CST (MainPID 781219), exact
cmdline preserved, cwd = merge worktree, serving merged code. Production `:8000`
untouched (pid 2568). Flags kept at the Captain's live R5-alone combination.

Fixture: QA Test room rebuilt to spec — Maggie 4 tones (4/4/10/4 s), user 2 (2 s),
Scarlett 3 (3 s); 24 kHz 16-bit mono sine tones; clip names satisfy `_CLIP_NAME_RE`.

1. **Clause 1 — refresh → click mid-conversation bubble:** clicked Maggie item index 2
   after a full page reload. DOM (immediate post-click): `activeIdx: 2, mode: sequence`
   — playback started AT the selection and the illuminator landed on it (with the bug it
   would have started at index 0). Screenshots `01-fixture-loaded.png`,
   `02-click-item2-immediate.png` (1920×1080); vision_analyze confirms the red
   illuminator ring on the 3rd button of Maggie's row.
2. **Clause 2 — live-session (no-refresh) regression:** within one page load: click
   index 2 → sequence played → natural end (DOM: `mode: null`, `activeCount: 0`) →
   re-click index 1 → started at index 1 (`activeIdx: 1, mode: sequence`). Screenshots
   `03-sequence-end-idle.png`, `04-reclick-item1-starts-at-1.png`.
3. **Clause 3 — full playthrough then re-click** (the Captain's exact complaint: "even if
   I let it play through it's still only goes back to the beginning"): clicked item 1 →
   illuminator walked 0→1→2→3 at t=0/4/8/18 s (matching the 4/4/10/4 s tone durations)
   → retired at t=22 s → re-clicked index 2 → **started at index 2**
   (`activeIdx: 2, mode: sequence`). Screenshot
   `05-full-playthrough-then-reclick.png`; vision_analyze confirms the illuminator on
   the 3rd button.

All five screenshots vision_analyzed: QA Test room, 4 message rows, 9 audio buttons,
layout intact, no defects. Note on shot 03: the clicked button shows a hover ring in the
pixels (cursor parked at the click coordinates); the DOM state asserted before capture
was clean idle (`activeCount: 0`, `mode: null`, zero `.speaking` rows), so the ring is
browser `:hover` styling, not a residual illuminator.

## Constraints honoured

- **No GitHub push** — local commits only (Captain's per-action approval rule).
- Production `:8000` / `talkwithme.service` untouched throughout.
- `:8001` transient unit restarted with its exact original cmdline.
- QA flags left at the Captain's live combination (`restart_full_sequence: true`,
  `resume_from_selection: false`) for his retest.

## Wave status

Implementation + gates + AC7 QA complete. **Awaiting Captain retest on :8001 →
CAPTAIN VERIFIED comment → wave closes.** GitHub push remains the Captain's per-action
call.