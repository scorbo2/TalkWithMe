# REPORT — TalkWithMe Play & Playback Comprehensive (MERGED deliverable)

Branch: `feature/play-playback-comprehensive` · Worktree:
`/home/llm/Program development projects/talkwithme-playback/merge`
Base: `5aa378a` · Spec commit: `545012c` · Spec: `docs/spec-play-playback-comprehensive.md` (binding)

## Authorship (dual-track wave, 2026-12-26 revision)

- **Track A** — Data profile, kanban `t_5322fd75`, branch `twm-playback-track-a` @ `ad78d36`
  (6 commits from base; pytest 1150 ≥ 1142 baseline; Node 15/15; clean tree; REPORT committed).
- **Track B** — O'Brien profile, kanban `t_6790a86e`, branch `twm-playback-track-b` @ `e33d301`
  (7 commits from base; pytest 1153 ≥ 1142 baseline; Node 15/15; clean tree; REPORT committed).
- **Merge + visual QA** — Ava (default profile), kanban `t_e76fb323`. Ava picked the best
  pieces per requirement (R1–R8), implemented the merged result, fixed one merged defect,
  and ran the spec §8 visual-QA gate on a :8001 test instance. Production :8000 untouched.

## Merge history

```
(HEAD, after this report) docs: merged REPORT — dual-track deliverable, both sign-offs
34399de fix(playback): R8 visual obviousness — disabled transport buttons join stop's dimming
890044f feat(playback): merged R5/R6 precedence — Track A semantics on Track B mechanics
2b0f20d Merge branch 'twm-playback-track-b' into feature/play-playback-comprehensive
e33d301 (Track B tip) … 545012c (spec) … 5aa378a (base)
```

`2b0f20d` merged Track B into the branch (17 files, +2076/−9, clean tree). `890044f`
ported Track A's R5/R6 click semantics onto Track B's mechanics (+3 precedence tests).
`34399de` fixed defect D1 found during visual QA (+1 CSS contract test).

## Merge decisions

1. **Base = Track B.** Its state machine (`playbackState` in `static/tts.js`), section-level
   partial PUT contract, `AudioContext.suspend()/resume()` pause (frozen clock), header
   button ids (`#btn-skip-back` / `#btn-pause-play` / `#btn-skip-forward`), and live-streaming
   navigation (`liveNavTo()`) were kept wholesale. Track A's separate `static/playback.js`
   module was deliberately NOT carried over — one state shape, one file, per spec §2.
2. **Track A's R5/R6 semantics ported by hand** (`890044f`): S1 ON → click restarts the full
   sequence from item 0; S2 ON → click starts from the clicked item; **both ON → selection
   wins** (spec V6 precedence). Track B's original mechanic collapsed both settings to
   "clicked item"; Track A's differentiated semantics are the spec-correct reading and are
   now locked by 3 tests in `tests/test_playback_state.js`.
3. **Track A's full-replacement PUT rejected.** A full-replacement `playback` section would
   wipe the flags whenever a client omits them — exactly the `show_tool_calls` reset bug
   pattern AGENTS.md forbids. Track B's section-level partial update (absent key = keep
   current values) is the merged contract.
4. **Defect D1 fixed in the merge** (`34399de`): disabled transport buttons rendered at full
   opacity (only `#btn-stop-audio:disabled` had the dimming rule). Spec R8 + R2 make
   undimmed disabled controls a genuine defect. Fix: one shared rule dimming all four
   transport buttons (opacity 0.35, `cursor: not-allowed`), plus a CSS contract test that
   fails if any of the four loses the rule.
5. **Track A's illuminator ownership guard: moot.** Track B's D5 ownership tokens
   (`setIlluminator()` token + `clearIlluminatorFor(token)` no-op-when-stale) and its
   issue-#174 `belongsToMessage()` conversions provide the same late-callback protection.
   No follow-up needed.

## Divergence table (as merged)

| Aspect | Track A | Track B | Merged outcome |
|---|---|---|---|
| PUT `playback` | full replacement | section-level partial | **B** (wipe-safety) |
| Architecture | new `static/playback.js` | ~597 lines in `static/tts.js` | **B** |
| State shape | frozen `PLAYBACK_PHASE` | `{phase, mode, messageId, items, index, session}` | **B** |
| Button ids | `#btn-playback-*` | `#btn-skip-back` etc. | **B** |
| Illuminator | `belongsToMessage()` guard (#174) | ownership tokens + `.audio-item-active/-paused` CSS + contract test | **B** (A's guard moot, see decision 5) |
| Skip-back | restartFirst/pending | `skipBackPresses` counter | **B** |
| Live streaming nav | not covered | `liveNavTo()` | **B** |
| R5/R6 click semantics | S1 full / S2 selection / both→S2 | either ON ⇒ clicked item | **A's semantics** (spec V6), on B's mechanics |

## Per-requirement status (merged, live-QA verified on :8001)

| Req | Status | Evidence |
|-----|--------|----------|
| R1 per-item illuminator | done | G6-playing-clean.png (pixel+vision PASS: exactly one accent-lit button), shot 19, DOM polls G4/G5 (`nAct=1`, index tracks sequence 2→3, `srcs=1`, `ctx=running`, button identity stable across progression) |
| R2 pause/play | done | G5-paused-verified.png (pixel+vision PASS: paused item lit, ▶ icon, frozen clock), F2-paused-dark, QA-A live (pause froze clock 2.112→2.112; resume restored) |
| R3 skip-back | done | QA-A live: first press restarts current item, later presses step, head clamps without wrap |
| R4 skip-forward | done | QA-A live: steps one item; tail clamp idempotent no-op at last item |
| R5 restart-full-sequence | done | QA-A live (S1 ON → click restarts sequence from item 0); settings persistence verified across reload |
| R6 resume-from-selection | done | QA-B live (S2-only → start at clicked index 2; both ON → selection wins, index 1 not 0); room scoping live (room switch fully clears transport, no auto-resume on return) |
| R7 Stop invariance | verified | Shot 14 (vision PASS), QA-B (stop mid-sequence → fully settled, no phantom resume), G4/G5/G6 (stop → clean idle every time); all pre-existing suites green untouched; `tts.cancel_generation_on_stop` path unchanged |
| R8 styling & a11y | done | Illuminator CSS across all four themes via variables; D1 fix (`34399de`) + CSS contract test; transports dimmed when disabled (shot 15, F6); `title` + `aria-label` on all transport buttons |

## Gate evidence (V8) at merged HEAD

- pytest: **1153 passed** (baseline 1142) — `.venv/bin/python -m pytest` (no CLI `-q`;
  pytest.ini `addopts = -q` doubles it and hides the summary).
- Node suites: **15/15 passed, 0 failed** (`node_sweep.sh` over `tests/test_*.js`).
- `tests/test_playback_state.js`: **36/36** (Track B's 32 + 3 merged-precedence tests +
  1 D1 CSS contract test).
- No code changes since `34399de` (QA fixtures only — all untracked, never committed).

## Visual QA (spec §8, V1–V9) — CLOSED

Test instance: uvicorn `app.main:app` on **127.0.0.1:8001** (own venv; production :8000 and
its systemd unit never touched). QA fixture room "QA Test" (synthetic tone WAVs + handwritten
`history.json`; production `settings.yaml`/personas copied read-only as untracked fixtures).
Browser session `twm-qa`; screenshots in `~/.hermes/cache/scratch/twm-playback-qa/`.

Verified states (shots): V1 header order/glyphs/disabled (01) · room history render (02) ·
settings modal defaults both unchecked (03) · legacy replay V7-pre (04/05) · D1 dimming
(15, F6) · sequence playback + illuminator (**G6-playing-clean**, 19, G4/G5 DOM polls) ·
paused (**G5-paused-verified**, F2, 17/18) · all four themes (16-dark/light/matrix/blues,
F1/F3/F4/F5b) · stop invariance (14) · settings modal both-ON (F7) · clean idle (H1, F6).

**Adjudication notes (method, for future QA runs):**

- **Computed-style reads without a preceding `capture_screenshot()` can be stale** in this
  harness (proved: same button read navy before a capture, accent after — the capture forces
  the paint flush). Post-capture reads are authoritative; pixel sampling (PIL) is the final
  arbiter for colour/count claims.
- **`capture_screenshot()` latency is variable (~0.4–8 s).** Every apparent "playback died"
  observation (G1/G2/G3 runs) was ultimately **natural sequence completion** measured after
  a slow capture — never a killer. G4/G5 fine-grained polling proved 13+ s of perfect
  stability (`nAct=1`, `srcs=1`, `ctx=running`, illuminator tracking index progression).
- **vision_analyze is unreliable for fine colour/count on this UI** (three claims
  contradicted by DOM/pixels: "all buttons orange" = the pre-existing 🔁 glyph; "two lit"
  = transition frames/glow bleed). Its layout/theme/cursor claims were consistently correct.
  Colour/count assertions must be overruled by pixel sampling or post-capture DOM reads.
- **Clip filenames must satisfy `_CLIP_NAME_RE`** (`app/persistence.py`: digits-only or
  `pending_<hex8>` index segment) — letter-suffixed fixture names 404 at the serve route.
- QA fixture Maggie tones regenerated to 4/4/10/4 s (`_10.._13.wav`) so captures land
  mid-item; superseded `_0.._3.wav` remain on disk, unreferenced. Untracked; never committed.
- Playback flags left **both ON** on :8001 for Captain's live test; shipped defaults are
  unchecked (documented in shot 03). Toggle in General Settings → Chat Behaviour.

## Known gaps / follow-ups

- None blocking. Optional polish: the paused pulse cue is subtle in stills (animation
  invisible in a screenshot; F2/G5 vision PASS; motion is fine live).
- Track A's `static/playback.js` and button ids were not carried over (decision 1) — its
  branch remains available at `twm-playback-track-a` for reference.

## How to run the test instance

```bash
cd "/home/llm/Program development projects/talkwithme-playback/merge"
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8001
# open http://127.0.0.1:8001 — room "QA Test" carries the seeded audio fixture
```

Production (:8000, `/home/llm/voice-stack/TalkWithMe/`) was used read-only as a reference
for fixture seeding and was never modified.

## Upstream

Local-only per the completion contract. Push/PR = Captain's call, always (standing rule:
nothing loads to GitHub without direct per-action permission).