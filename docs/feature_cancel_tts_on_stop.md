# Cancel TTS generation on stop

This document describes the `tts.cancel_generation_on_stop` setting: an option
in the settings modal that, when enabled, makes the top-bar stop button cancel
the current response's TTS work — not just mute it.

## Current state

Before this feature, the stop button was a TEMPORARY MUTE by design
([`feature_stop_button.md`](feature_stop_button.md)): clicking it stopped
playback, disabled the button, and marked queued audio persist-only — but the
frontend queue kept POSTing every remaining sentence to `/api/tts`, and the TTS
engine kept synthesizing audio that was fetched and persisted but never played.
From the user's seat: hit stop, and the TTS work kept coming in the background
anyway.

## Desired state

A new checkbox in the settings modal's TTS section — "Cancel TTS generation
when stopping" (`sf-tts-cancel-on-stop`), **off by default**. When enabled,
clicking stop cancels ALL TTS tasks going to the text-to-speech server for the
current response: in-flight synthesis and queued sentences alike. Cancellation
hits just the current tasks — when another interaction starts, TTS generates
like normal again (not sticky).

## The setting

`tts.cancel_generation_on_stop` (boolean, default `false`) rides the EXISTING
settings mechanism: `TTSConfig` in `app/config.py`, the
`TTSSettingsRequest`/`TTSSettingsResponse` models in `app/models.py`, and the
GET/PUT `/api/settings` round-trip into `settings.yaml`. No new endpoint, no
env var. The `tts` section is a full-replacement payload (the documented
contract in `app/routers/settings.py`), so a client that never heard of the
field saves `false` — the default is the safe direction for both an old
frontend and a hand-built PUT.

The frontend applies the saved value in two places and nowhere else: page load
(`app.js` `loadGeneralSettings()`, strict `=== true` so an absent field keeps
the old behavior) and after every settings save (`settings.js`
`submitSettings()`, same source as `ttsStreaming` — the page runs with what it
just saved). The runtime flag is `ttsCancelOnStop` in `static/state.js`,
default `false`.

## Frontend cancellation (static/tts.js)

`stopAudioPlayback()` still mutes first, exactly as before; when the flag is
on it then calls `cancelTtsGenerationForCurrentReply()`, which tears down the
stopped response's TTS work in three layers:

1. **Queued sentences are dropped** from all three pipeline queues
   (`audioQueue`, `ttsRequestQueue`, `audioBufferQueue`) — they never reach
   `/api/tts`. Sentences that arrive AFTER the cancel are blocked by the
   enqueue gate in `enqueueTTS()`/`enqueueStreamingTTS()`: the gate requires
   BOTH `ttsCancelOnStop` AND `audioPlaybackStopped`, so with the option on
   but no stop clicked (the first reply of a session), TTS generates exactly
   as before — the setting alone never gates anything.
2. **In-flight `/api/tts` fetches are aborted** through per-message
   `AbortController`s registered in `ttsFetchAborts` (a Map keyed by
   controller, valued by the message ID each fetch synthesizes for). Only
   while the flag is on — with the option off, `signal` stays `undefined` and
   the request goes out byte-for-byte as before. An aborted fetch rejects
   with an "AbortError"; `isAbortError()` recognises it and the pipeline owes
   neither a retry nor a verdict — no `.tts-note` under the bubble, no loud
   failure. `fetchTTS()` removes its registry entry when the fetch settles
   (success OR abort), so a later stop can never abort settled work.
3. **Decoded-but-unplayed buffers** of the stopped message are discarded from
   `audioBufferQueue`: a cancelled response must not resume playback later
   when an UNRELATED replay click lifts the mute.

**Scope is the current response only**, by the same `belongsToMessage` rule
the voice-verdict path uses (issue #174): other responders' queued sentences
and in-flight fetches keep running — the cancel says nothing about them — and
a message the server never identified (no `message_id` on "start") is nobody's
to cancel.

**Not sticky:** the cancellation hangs off the mute flag's lifecycle. The
existing mute-lift paths are unchanged — the next user prompt
(`chat.js` `sendMessage()`) and a replay click both clear
`audioPlaybackStopped` — and with the mute gone the enqueue gate is open
again, so the next interaction's TTS generates like normal under the setting
either on or off.

### What happens to audio that already arrived (decision)

Audio that FULLY arrived before the cancel stays persisted and replayable:
its replay button under the bubble survives, and a replay click plays it (a
replay click lifts the mute, per the stop-button doc). Rationale: the work
was already done and paid for before the cancel, the user may want it, and
discarding it would make stop destructive in a way mute-only stop never was.
What the cancel DOES discard is work not yet done: queued sentences, aborted
in-flight fetches, and buffers decoded but never played — a cancelled reply
must not blare out later from an unrelated replay click. The cancelled
reply's text stays in the chat; it simply gets no audio.

## Server-side continuation (investigation + decision)

**Investigation:** does `POST /api/tts` keep synthesizing after the client
aborts the fetch? YES. FastAPI does not cancel the endpoint coroutine on
client disconnect — uvicorn only stops reading and writing the connection —
so without a watch, an aborted `/api/tts` fetch left the engine synthesizing
to completion and the handler's work wasted.

**Decision:** cancellation is made effective server-side too, unconditionally
(not gated by the setting). `tts_proxy()` in `app/routers/tts.py` now:

- checks `request.is_disconnected()` BEFORE starting synthesis (a client
  already gone never buys the engine a synthesis);
- wraps `synthesize()` in a task and watches it every 250 ms
  (`_DISCONNECT_POLL_S`): the moment the connection drops, the task is
  cancelled and the engine's work stops;
- answers `499` on both exits — for logs and proxies only; an aborted client
  never reads it. The 499 bodies keep the refusal-key contract
  (`refusal: null` — a disconnect says nothing about a voice), so the
  client's "no refusal key = not this router's answer" rule stays intact
  (pinned by the AST guard in `tests/test_routers_tts_stt.py`, which counts
  the handler's failure exits).

Why unconditional: with the setting OFF the frontend never aborts a fetch, so
the disconnect path only fires when the client is genuinely gone (page close,
network drop) — cancelling synthesis for a departed client is pure waste
reduction, never a behavior change for a connected client. Gating the server
on the setting would require shipping the flag on every request (protocol
surface) to save nothing the unconditional watch does not already save. The
watch costs one cheap non-blocking receive-poll per 250 ms during an idle
synthesis, and a task wrapper whose `finally` cancels the synthesis if the
handler itself is cancelled (server shutdown) — the old inline `await` was
cancelled with the handler implicitly; this makes it explicit.

## Findings (out of scope, noted not implemented)

The LLM stream is NOT cancelled by stop: after the cancel, the response's
tokens keep arriving from `/api/chat` and the sentence splitter keeps running;
the enqueued gate is what keeps the stopped reply's sentences off the wire.
Stop could plausibly abort the LLM stream too (the Captain's complaint was
about TTS work, and the spec scoped this to TTS tasks only) — noted here for
the merge card, not implemented.

## Tests

- `tests/test_tts_cancel_on_stop.py` — the setting's defaults (false in
  config, request, and GET payload), the settings.yaml persistence
  round-trip, the full-replacement reset, and the three `/api/tts`
  disconnect-cancellation behaviors (gone-before-synthesis,
  mid-synthesis-cancel, connected-client regression) plus the synthesis
  exception still propagating.
- `tests/test_tts_cancel_on_stop.js` — the frontend half: queue teardown
  across all three queues with other responders surviving, in-flight aborts
  on both fetch pipelines (clean settle, no verdict, no dangling button),
  the post-cancel enqueue gate, the flag-AND-mute gate rule, not-sticky via
  the real `sendMessage()`, arrived-audio-stays-replayable, and the
  setting-off byte-identical path (no signal ever rides a fetch).
- `tests/test_stop_button.js` — unchanged: the setting-off mute semantics
  stay pinned by the pre-feature suite.