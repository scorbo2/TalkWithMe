# Streaming-TTS client resilience (issues #169, #173, #174)

What `static/tts.js` does when an engine refuses to speak. The server-side half of
this story — the refusal class in the response body — is
[feature_tts_voice_verdict.md](feature_tts_voice_verdict.md).

## The rules in force

- **The client pre-filters FORM, never SCRIPT.** Only a chunk with no letter at all
  (`\p{L}`) is dropped locally. Any chunk carrying a letter of any script is sent and
  the **engine** decides which scripts its voice carries.
- **A refusal-classed failure** (`isVoiceVerdict(err)`, never a status comparison) records
  a verdict against **the message that asked** and drops that message's queued sentences,
  printing exactly one `.tts-note` under its `.bubble-content`.
- **Everything that is not a refusal** (a 5xx, a request FastAPI rejected on shape, a proxy
  422) leaves every later sentence queued, shows no note, and is `console.error`-ed.
- **Verdicts are keyed by message ID, never by "the current reply"**, and an item with no
  message ID condemns nobody. Gate IDs with `isKnownMessageId()`, compare them with
  `belongsToMessage()`.
- **One refusal condemning a whole reply is accepted**, and pinned (see below).
- Verdicts are cleared on the `start` event, in **both** streaming and non-streaming mode.

## The narrative

**Streaming-client resilience** (`static/tts.js`): the browser pre-filters only the **letter-less** chunks (`isSpeakableText` tests form — fences, table rules, ellipses, timestamps, emoji — never script, see issue #169; the engine, not the client, is the authority on which scripts its voice carries), and a **refusal-classed** failure records a verdict against **the message that asked** (`ttsBrokenMessageIds`) — that message's queued sentences are dropped and one `.tts-note` line under its `.bubble-content` quotes the engine's reason — while anything the server did **not** class as a refusal (a 5xx hiccup, a request FastAPI rejected on shape, a proxy's 422) leaves every later sentence queued, shows **no** note, and is `console.error`-ed instead: a shape failure says nothing about the next sentence, which is a different and perfectly valid request (issue #173). `isVoiceVerdict(err)` is the one predicate, both queues call it, and two grep guards in `tests/test_tts_resilience.js` keep `static/tts.js` from comparing an HTTP status at all and from any new `static/*.js` special-casing 422 (`settings.js` is the one written-down exemption: it reads the 422 of a `/api/tts/capabilities?base_url=` **probe**). Keying by message ID is what makes "one broken voice never mutes a session" true for multi-reply turns and the echo chamber: a synthesis is still in flight when the next responder's "start" arrives, so a verdict must never be read from, or written to, "the current reply". The verdicts are cleared on the "start" event — in **both** modes, deliberately outside the `ttsStreaming` guard in `handleSSEEvent`, because the non-streaming queue records the same verdicts and nothing else ever cleared them. **One refusal condemns the whole message, and that is accepted (issue #169):** the refusal is read as a statement about the persona/engine pairing, so a *mixed-script* reply on a narrow engine can lose more audio than the letter-only pre-filter used to — a refused sentence landing first mutes its reply's voiceable siblings, one landing last prints the note under a reply that mostly spoke. Chosen over a client-side script fine enough to separate "this language has no voice here" from "this sentence has nothing to speak" (that table is the #169 bug), and pinned by both mixed-reply tests in `tests/test_tts_resilience.js`. **Non-streaming mode gets the same verdict line**: `processAudioQueue`'s catch routes a refusal-classed failure through `handleUnvoiceableVerdict` too (same `isVoiceVerdict` predicate — never a status) — before that, a persona the engine cannot serve produced pure silence in non-streaming mode (one item per reply, so there are no queued sentences to drop). Its non-verdict branch logs neutrally: that catch also sees decode/AudioContext/DOM errors, which never reached `/api/tts` and must not be described as "not a voice verdict". Locked in by `tests/test_tts_resilience.js` (plain Node). With no doc available (server without `/capabilities`), synthesis falls back to the core vocabulary plus all configured `tts.parameters` unfiltered, with one warning per base_url. TTS supports a `streaming` mode (sentence-by-sentence) controlled by `settings.tts.streaming`, reported in `/api/tts/health` so the frontend can pick its queueing strategy.

## The accepted trade-off, pinned rather than accidental

One refusal condemning the whole reply is a deliberate choice: the refusal is read as a
statement about the persona/engine pairing. A *mixed-script* reply on a narrow engine can
therefore lose more audio than the old letter-only table did. The cost is locked in by two
tests in `tests/test_tts_resilience.js` —
`processTTSRequests_onARefusedFirstSentenceOfAMixedReply_mutesTheRestOfThatReply` and
`processTTSRequests_onAMixedReplyWithTheRefusalLast_spokeTheRestAndStillPrintedOneNote`.
A change that wants different behaviour has to argue with those two tests, not with a user
report. The alternative that was rejected is a client-side script table fine enough to
separate "this language has no voice here" from "this sentence has nothing to speak" —
that table *is* the #169 bug.

## Emulating an engine is the stub's job

`engineThatRefuses()` in the test suite narrows the engine's phoneme coverage; `static/tts.js`
stays script-blind. The suite's two engine sentences are pinned **verbatim** and re-checked
against `../tts-serve/impl/server_luxTTS.py` when that checkout is present (the checkout must
be at tts-serve ≥ 1.5-dev/PR #71; the check says so loudly when it is older).

## Where it is locked in

`tests/test_tts_resilience.js` (plain Node) — including the two grep guards that keep
`static/tts.js` from comparing an HTTP status at all and keep any other `static/*.js` from
special-casing 422 (`settings.js` is the one written-down exemption: it reads the 422 of a
`/api/tts/capabilities?base_url=` **probe**), and the keying guard
`everyStaticScript_keysOnAMessageIdOnlyThroughIsKnownMessageIdOrBelongsToMessage`.
Server side: `tests/test_tts_stt_clients.py` + `tests/test_routers_tts_stt.py`.
