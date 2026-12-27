# Track B — cancel TTS generation on stop (wave twm-cancelgen)

Branch `twm-cancelgen-track-b`, base `a67fb96` (master). Track B of the dual-track
wave; worked independently, no sight of Track A's tree.

**Provenance note:** attempt 1 of this card crashed (exit 130, model-response
interruption) after landing three commits and an untracked backend test file.
This run did NOT take that work on trust: every diff was re-read against the
spec, the untracked test file was run (one test failed — a wrong expectation,
fixed below), and the full suites were re-run from this state. The rescue is
invisible in the history except where noted.

## What was built

### 1. The setting (commit 2ef5461)

`tts.cancel_generation_on_stop` (bool, default **false**) plumbed through the
EXISTING settings mechanism — `TTSConfig` (`app/config.py`),
`TTSSettingsRequest`/`TTSSSettingsResponse` (`app/models.py`), the
GET/PUT `/api/settings` round-trip (`app/routers/settings.py`), `settings.yaml`
persistence via the existing yaml_io path. No new endpoint, no env var. The
`tts` section's full-replacement contract means an old client's PUT saves
`false` — the safe direction.

UI: one checkbox row in the settings modal's TTS section
(`templates/index.html` `#sf-tts-cancel-on-stop`, "Cancel TTS generation when
stopping", with a field hint), collected into the PUT's tts section and
applied to the `ttsCancelOnStop` runtime flag (`static/state.js`,
`static/settings.js` populate+collect+save, `static/app.js` page-load apply
with strict `=== true`). The flag is applied in exactly two places — page load
and post-save — never edited at runtime on its own.

### 2. Frontend cancellation (commit 0f05aa3, static/tts.js)

`stopAudioPlayback()` still mutes first (unchanged), then — flag on — calls
`cancelTtsGenerationForCurrentReply()`, which tears down the stopped response's
work in three layers:

1. queued sentences of the stopped message dropped from all three queues
   (`audioQueue`, `ttsRequestQueue`, `audioBufferQueue`);
2. in-flight `/api/tts` fetches aborted through per-message
   `AbortController`s registered in `ttsFetchAborts` (Map, controller →
   message ID) — registered ONLY while the flag is on, removed when the fetch
   settles (success or abort), so settled work is never abortable;
3. decoded-but-unplayed buffers of the stopped message discarded.

Plus the enqueue gate in `enqueueTTS()`/`enqueueStreamingTTS()`: skip when
`ttsCancelOnStop && audioPlaybackStopped`, so post-cancel sentences never reach
`/api/tts`. `isAbortError()` recognises the rejection the pipeline then owes
nothing for (no retry, no verdict note, no loud failure).

### 3. Backend cancellation (commit 3299c74, app/routers/tts.py)

See §7 below. `tts_proxy()` checks `request.is_disconnected()` before
synthesis, then watches the synthesis task every 250 ms and cancels it when
the connection drops; both exits answer 499 (logs/proxies only) with the
refusal-key contract intact (`refusal: null`). The AST guard in
`tests/test_routers_tts_stt.py` was updated 6 → 8 failure exits.

### 4. Tests (this run)

- `tests/test_tts_cancel_on_stop.py` (8 tests): defaults false everywhere,
  GET payload always carries the flag, settings.yaml persistence round-trip,
  full-replacement reset to false, plus the three disconnect behaviours
  (gone-before-synthesis → 499 + engine never called; mid-synthesis → task
  cancelled, asserted via the stub's own CancelledError catch; connected
  client → audio verbatim) and synthesis exceptions still propagating.
  **Rescued file — one test was wrong**: it asserted `resp.status_code == 200`
  on the happy path, but `tts_proxy()` returns `result.audio` (a plain dict
  FastAPI serializes) on success, so a direct call gets the dict. Fixed to
  assert the dict body; the other 7 passed as written.
- `tests/test_tts_cancel_on_stop.js` (11 tests, new this run): the modal row
  ships unchecked; settings.js/app.js/state.js wiring scraped; queue teardown
  across all three queues with other responders surviving (their work still
  fetches + persists + gets a replay button); in-flight aborts on BOTH fetch
  pipelines (signal fired, clean settle, no verdict note, no dangling button,
  registry empty); post-cancel enqueue gate; the flag-AND-mute gate rule (the
  setting alone never gates a session's first reply); not-sticky via the real
  `sendMessage()` with a stubbed SSE stream; arrived-audio-stays-replayable
  (button survives, replay click lifts the mute and plays); setting-OFF
  byte-identical (no `AbortSignal` ever rides a fetch, registry stays empty,
  later sentences still fetch + persist).

### 5. Docs (this run)

- `docs/feature_cancel_tts_on_stop.md` — the feature doc, house style
  (current state → desired state → design → decisions → findings → tests).
- `docs/README.md` — the new doc listed under "Original implementation
  plans". **Merge-card action:** the doc is currently reachable ONLY via the
  README plan list (AGENTS.md is approval-gated and untouched here). When the
  merge card cites the doc from AGENTS.md it must ALSO remove the README
  listing — `test_docs_readme_plan_list_never_lists_a_doc_agents_md_relies_on`
  fails if a doc is both cited and listed.
- `docs/testing.md` — coverage-map entry for the new JS suite.

## Key decisions

1. **§7 server-side investigation — the answer is YES, it keeps synthesizing.**
   FastAPI does not cancel the endpoint coroutine on client disconnect;
   uvicorn only stops reading/writing the connection. Without a watch, an
   aborted `/api/tts` fetch left the engine synthesizing to completion.
   Decision: implement the watch (pre-check + 250 ms poll of
   `request.is_disconnected()`, cancel the synthesis task on drop, 499 for
   logs/proxies). **Unconditional — not gated by the setting.** Rationale:
   with the setting OFF the frontend never aborts a fetch, so the disconnect
   path only fires when the client is genuinely gone (page close, network
   drop) — cancelling for a departed client is pure waste reduction, never a
   behavior change for a connected client; gating the server would mean
   shipping the flag on every request (protocol surface) to save nothing the
   unconditional watch does not already save. The 250 ms poll costs one cheap
   non-blocking receive per quarter second during an idle synthesis.
2. **§6 arrived-audio decision:** audio that FULLY arrived before the cancel
   stays persisted and replayable (button survives; a replay click plays it
   and lifts the mute). The work was already done and paid for; discarding it
   would make stop destructive in a way mute-only stop never was. What the
   cancel discards is work NOT yet done: queued sentences, aborted fetches,
   unplayed buffers — a cancelled reply must not blare out later from an
   unrelated replay click. Documented in the feature doc.
3. **Gate = flag AND mute.** Gating on the flag alone would block the first
   reply of every session while the option is on; gating on the mute alone is
   today's behavior. The conjunction gives "cancel the CURRENT response"
   exactly, and is pinned by a dedicated test.
4. **Scope = the stopped message only**, by the `belongsToMessage` rule the
   voice-verdict path already uses (issue #174): other responders' queued
   sentences and in-flight fetches keep running; an unidentified message
   (no `message_id` on "start") is nobody's to cancel. Pinned by test.
5. **Not sticky** falls out of the mute flag's lifecycle: the existing
   mute-lift paths (next prompt, replay click) are untouched, and the gate
   reopens with the mute. Exercised through the real `sendMessage()` in both
   the ON and OFF directions.
6. **Registry hygiene:** `fetchTTS()` deletes its `ttsFetchAborts` entry in a
   `finally` — a settled controller is never abortable by a later stop. The
   `signal` rides the request only while the flag is on, so the OFF-path
   request is byte-for-byte the old one.

## Findings (noted, NOT implemented — spec §8)

Stop does not cancel the LLM stream: after the cancel, `/api/chat` tokens keep
arriving and the sentence splitter keeps running; the enqueue gate is what
keeps the stopped reply's sentences off the wire. Aborting the LLM stream on
stop is a reasonable follow-up (it would save the token spend too) but is out
of this feature's scope — flagged in the feature doc's Findings section for
the merge card.

## Test results (this run, fresh `.venv`, Python 3.14.9)

- `python -m pytest -p no:warnings` → **1142 passed** in 5.30s, exit 0
  (includes the 8 new backend tests; the AST failure-exit guard updated 6→8).
- All 14 JS suites under `tests/` → **318 pass, 0 fail**, each exit 0
  (13 pre-existing suites unchanged and green — zero regressions; the new
  `test_tts_cancel_on_stop.js` adds 11).
- `tests/test_docs.py` → green (new doc reachable via the README plan list;
  every reference resolves).

## Known gaps / minor notes

- The disconnect watch lands cancellation within ~250 ms of the abort, not
  instantly (poll granularity, deliberate trade-off documented in
  `app/routers/tts.py`).
- The handler's `finally` cancels a still-pending synthesis task on early
  exit (server shutdown) without awaiting it — the cancellation is scheduled
  and unwinds on the next loop tick. Harmless in practice; noted for the
  reviewer.
- The JS suite's abort stub rejects with a plain `Error` named "AbortError"
  (what the real fetch rejects with is a DOMException of that name);
  `isAbortError()` reads only `.name`, so the harness mirrors the wire-visible
  contract — called out in the suite header.
- docs/README.md plan-list promotion is a merge-card action (see §5 above).