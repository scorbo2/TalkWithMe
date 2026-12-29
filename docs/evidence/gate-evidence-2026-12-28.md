# Gate evidence — merged playback branch (task t_66cce004)

> Placement: this lives in `docs/evidence/`, not `docs/` root, on purpose.
> `tests/test_docs.py::test_every_design_doc_is_cited_by_agents_md_or_listed_as_a_plan`
> scans `docs/*.md` (non-recursive) and requires every file there to be cited by
> `AGENTS.md` or listed as a plan in `docs/README.md`. Gate evidence is a
> point-in-time record, not a design doc, so it gets its own subdirectory —
> which the non-recursive glob correctly does not treat as a design doc.

- Date: 2026-12-28
- Workspace: /home/llm/Program development projects/talkwithme-playback/merge
- Branch: feature/play-playback-comprehensive
- Merged (code) HEAD: `7111a81b6caba52494634636b9f0ee4a8a34b3f3` — the merge commit whose code both suites verify.
- Verified-green commit: `27798647b50cfee53f5e67c676f1b1f9adb7b049` — both suites re-run from scratch here (pytest 1153 passed, Node 15/15, clean tree). This evidence content is committed on top of that commit; the merge→here delta is docs-only (evidence added, then relocated to `docs/evidence/`), so the code is identical to the merge.
- `git status --porcelain`: empty — clean tree.
- Fresh venv: `/home/llm/.hermes/cache/scratch/twm-merge-gates-venv` (Python 3.14.9; pins from `requirements-dev.txt`: fastapi 0.141.1, starlette 1.10.0, httpx 0.28.1, pydantic 2.13.5, pytest 9.2.0).
- Production `:8000` (`talkwithme.service`) and QA `:8001` were NOT touched.

## Verification history

1. Both suites run green at the merge head `7111a81` (pytest 1153 passed; Node 15/15).
2. Evidence committed at `docs/gate-evidence-2026-12-28.md` (`f1fda16`) — this tripped
   `test_docs.py::test_every_design_doc_is_cited_by_agents_md_or_listed_as_a_plan`
   (a new `docs/*.md` must be cited by AGENTS.md or listed as a plan).
3. Fixed by relocating to `docs/evidence/` (`2779864`); re-ran BOTH suites from scratch:
   pytest 1153 passed (exit 0), Node 15/15. Code identical to the merge.

## pytest — full suite

Command: `<venv>/bin/python -m pytest` (cwd = repo root, `pytest.ini`)

**Result: 1153 passed, 6 warnings in 5.74s — exit 0.** ≥ 1142 baseline, zero failures, zero errors.

(The 6 warnings are the documented third-party `StarletteDeprecationWarning` plus pre-existing
fake-stream `RuntimeWarning`s in `tests/test_llm.py` — not failures; AGENTS.md sanctions the
Starlette one explicitly.)

Verbatim tail of the final run:

```
........................................................................ [ 99%]
.                                                                        [100%]
=============================== warnings summary ===============================
../../../.hermes/cache/scratch/twm-merge-gates-venv/lib/python3.14/site-packages/fastapi/testclient.py:1
  /home/llm/.hermes/cache/scratch/twm-merge-gates-venv/lib/python3.14/site-packages/fastapi/testclient.py:1: StarletteDeprecationWarning: Using `httpx` with `starlette.testclient` is deprecated; install `httpx2` instead.
    from starlette.testclient import TestClient as TestClient  # noqa

tests/test_llm.py::TestStreamChat::test_stream_chat_yields_tokens_in_order_and_skips_malformed_lines
tests/test_llm.py::TestStreamChat::test_stream_chat_sends_configured_payload
tests/test_llm.py::TestLlmClientHeaders::test_stream_chat_sends_bearer_header_when_key_from_env
tests/test_llm.py::TestLlmClientHeaders::test_stream_chat_sends_no_auth_header_without_key
tests/test_llm.py::TestLlmClientHeaders::test_api_key_never_reaches_the_log
  /home/llm/.hermes/tools/python-3.14.9+20261021-linux-x64/lib/python3.14/asyncio/base_events.py:745: RuntimeWarning: coroutine method 'aclose' of 'FakeStreamResponse.aiter_lines' was never awaited
    self._ready.clear()
  Enable tracemalloc to get traceback where the object was allocated.
  See https://docs.pytest.org/en/stable/how-to/capture-warnings.html#resource-warnings for more info.

-- Docs: https://docs.pytest.org/en/stable/how-to/capture-warnings.html
1153 passed, 6 warnings in 5.74s
```

## Node suites — all 15

Command: `node tests/test_<name>.js` for each suite (Node v26.9.0, standalone, no npm/network)

**Result: 15/15 suites passing, 0 failed, 354 total assertions.**

> Note: the task body said 14/14; the merge added `tests/test_playback_state.js`, so there are
> 15 suites. All 15 are green (playback suite: 36/36).

Per-suite summary (pass / fail / skipped):

| suite | pass | fail | skipped |
|---|---|---|---|
| test_avatar_size | 21 | 0 | 0 |
| test_copy_button | 19 | 0 | 0 |
| test_llm_api_key_ui | 13 | 0 | 0 |
| test_message_id | 5 | 0 | 0 |
| test_modal_backdrop | 45 | 0 | 0 |
| test_persona_form | 21 | 0 | 0 |
| test_persona_picker | 6 | 0 | 0 |
| test_playback_state | 36 | 0 | 0 |
| test_sentence_split | 24 | 0 | 0 |
| test_speaking_highlight | 6 | 0 | 0 |
| test_stop_button | 7 | 0 | 0 |
| test_tts_cancel_on_stop | 11 | 0 | 0 |
| test_tts_resilience | 37 | 0 | 0 |
| test_tts_settings | 91 | 0 | 0 |
| test_voice_badge | 12 | 0 | 0 |

Verbatim tail of `tests/test_playback_state.js` (final run):

```
ℹ tests 36
ℹ suites 0
ℹ pass 36
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1199.337751
```