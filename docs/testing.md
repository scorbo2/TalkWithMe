# Test architecture and coverage map

The operational rules for running and extending the suite live in [AGENTS.md](../AGENTS.md)
("Testing"). This document holds the *detail*: what each file covers, why the harnesses are shaped
the way they are, and the harness invariants that a test can silently lose without going red.

## Hermetic by design

**No servers needed.** Every external HTTP endpoint (LLM, TTS, STT, MCP) is faked via
`tests/factories.py` (fake `httpx.AsyncClient`s, config factories, SSE helpers). The suite must
run — and pass — with nothing but Python installed. That is why the plain-Node frontend suites are
*not* collected by pytest: see "The pytest/Node split" below.

## Isolation: the autouse fixture

`tests/conftest.py` has an autouse fixture that points every module-level global at per-test
`tmp_path` state: the config caches in `app/config.py`, `_PERSISTENCE_ROOT` (in both
`app/persistence.py` and `app/routers/persistence.py` — the router imported it *by value*, so it
needs its own patch), the `session` singleton, the MCP tool registry, the TTS capabilities cache
in `app/services/tts_client.py` (and that module's `_reference_text_verdict_warned_for` log-dedupe
set — `invalidate_capabilities()` clears it, the fixture says so explicitly), the LLM API key
cache in `app/services/llm_auth.py` (its `_PROJECT_ROOT` is re-pointed to `tmp_path` and
`TALKWITHME_LLM_API_KEY` is deleted from the environment, so a test's key — or the developer's
real one — never leaks into another test), and the once-per-URL cleartext-warning dedupe set in
`app/services/llm.py`. Real `settings.yaml` / `Personas/` / `chatrooms.yaml` / `chatrooms/` /
`llm_api_key` data is never read or written. **If you add a new module-level global to the app,
add it to that fixture.**

## The pytest/Node split

`tests/test_persona_form.js` runs with plain Node 20+ — no npm packages, no network: `node
tests/test_persona_form.js`. It evaluates the real `static/utils.js` + `state.js` + `persona.js`
in a fresh `vm.Context` per test against a minimal DOM stub, stubs `fetch` to capture the
multipart `FormData`, and drives the real `openPersonaForm()`, Remove-button listeners, file-input
change handlers, and `submitPersonaForm()`. It exists to lock in the invariants that
`remove_avatar_image` / `remove_reference_audio` are sent **only** after an explicit "Remove"
click — never derived from server-side file presence (that bug silently deleted a persona's avatar
and reference audio on every plain text save) — and, by the same rule, that `clear_memories` is
sent only after an explicit "Clear saved memories" click while `memory_size` is **always** sent
(the update endpoint requires it; an omitted value must not silently reset the persona's memory
budget). It also locks in the Persona Editor list's avatar bubbles: the persona's avatar image
(via the avatar endpoint, name percent-encoded) when the summary reports one, the colored
first-initial bubble **only** as a fallback — no image flag, or a stale flag whose endpoint errors
(`onerror` degrades the bubble to the initial) — the same rule the sidebar follows, both sharing
`renderPersonaAvatar()` in `static/utils.js`. That suite also pins the shared helper **at the
helper**: it owns at most ONE child of the bubble (its image, or its initial), and its `onerror`
fallback may remove only that image — `replaceAvatarImageWithInitial()` in `utils.js` snapshots
the children that are not its own and hands them back, because the sidebar appends its 🔇 mute
badge into the same `.persona-avatar` div after the helper returns, and the bulk `innerHTML = ""`
fallback it replaced deleted the one element explaining why a persona is silent. All three
persona-suite DOM stubs therefore model `textContent` assignment as replacing every child element
(the real DOM's rule); a stub where it is a plain string hides that bug class entirely.
`tests/test_persona_picker.js` uses the same harness (fresh `vm.Context`, minimal DOM stub) but
loads `static/utils.js` + `state.js` + `chatrooms.js` and drives the synchronous
`renderPersonaPickerList()` against seeded `personas`/`roomPersonas`/`currentChatRoom` globals (no
fetch — the picker list must not hit the network). It locks in the picker modal's avatar bubbles
to that same shared rule: image when the summary reports one, colored initial only as a fallback
(missing flag or `onerror` on a stale flag), and that personas **already in the room are excluded
from the list entirely** (exact-name match, same as `applyChatRoomFilter`) — the old "(already in
room)" annotation is gone, with a dedicated "all configured personas are already in this room"
empty state distinct from the "no personas configured" one. `tests/test_tts_settings.js` uses the
same harness (fresh `vm.Context` per test, minimal DOM stub, stubbed `fetch`) but loads
`static/utils.js` + `state.js` + `tts-params.js` + `settings.js` and drives the real
`openSettings()`, the TTS enabled/Base-URL change listeners, and form submission against the real
tts-serve capabilities snapshots in `tests/fixtures/`. It locks in the T9 widget table (incl.
"null default ⇒ not a slider" and the integer-span rule), the app-managed-fields exclusion
(`text`/`audio_base64`/`reference_text`/`language` are never rendered), the "blank = let the
engine decide" collection semantics (blank optionals omitted;
checkboxes/sliders/selects-with-default always sent), the `array` parameter widget (flat scalar
item lists, tts-serve schema v2: a fixed item count renders one labeled row per item — the
engine's `item_labels[i]` when the spec advertises a well-formed list (exactly one non-empty
string per item), else the `name[i]` fallback, which mirrors the validators' item naming;
malformed labels degrade to the fallback and never to the JSON hatch — all-blank omits the
parameter, a partially filled one is a validation error and blank slots are never filled with
invented values; variable-size or malformed array specs fall to the raw-JSON escape hatch — tested
with synthetic docs since no shipped snapshot has an array param yet), the T10 version gate, and
the pass-through rule that a save with no capabilities document sends the saved `tts.parameters`
unchanged rather than `{}` (never silently wipe). It also locks in the reconnect feature (Refresh
button + Base-URL change listener probe the field's url via `?base_url=`; a scheme-less url gets
the specific 422 line, not "not reachable"; a same-URL refetch keeps in-flight slider edits
instead of re-filling from saved values, only a real engine switch shows the "edits discarded"
note, and opening the dialog is a fresh connect — the in-memory doc is cleared on open so unsaved
edits from a cancelled session cannot leak across opens), the "Reset to defaults" button above the
parameter list (re-renders the section from an **empty** saved-values map — the first-connect
state: no network traffic, a no-op when no document is renderable so the no-doc save pass-through
still protects the saved parameters, local until Save — an unsaved reset is discarded on reopen
while a same-URL refresh keeps the reset state on screen — and a save after a reset sends the
always-sent widgets at the engine's declared defaults while every blankable field is omitted,
dropping the saved customization), and — critically — the DOM stub's `children` are array-like
**non-Array** lists (HTMLCollection mimic), so the suite catches the regression class where code
gates on `Array.isArray(element.children)`: in real browsers that silently collects zero parameter
values on every save, wiping `tts.parameters` (the save→reopen round-trip test reproduces the
user-visible symptom: values reverting to the engine's doc defaults). Both files are kept out of
the pytest suite on purpose: pytest must stay runnable with nothing but Python installed.

`tests/test_tts_resilience.js` uses the same harness (fresh `vm.Context` per test, minimal DOM
stub, fake `AudioContext`, stubbed `fetch`/`uploadAudio`) and loads `static/state.js` + `utils.js`
+ `tts.js` + `chat.js`, driving the **real** `enqueueStreamingTTS` → `processTTSRequests` →
`fetchTTS` pipeline against canned `/api/tts` responses. It exists because a tts-serve engine
(1.5+, the release this client ships against) can refuse a request in two ways that need opposite
client behaviour (tts-serve schema v2 pre-flights): text with nothing to speak is a **422**
(LuxTTS' tokenizer keeps only ASCII letters, CJK ideographs and `<pinyin>`/`[tag]` parts, so a
closing code fence, a `|---|` table rule, a bare `...`, a timestamp or an emoji-only line — each
of which the splitter emits as its own chunk — is unvoiceable **to that engine**; that is LuxTTS'
coverage and nothing more: `server_qwen3TTS` ships ten languages including ru/ja/ko,
`server_indexTTS` ships ar, `server_ming3TTS` ships ja/ko), and a reference clip with no
recognizable speech in its `prompt_duration` window is a **400**; the router forwards **both** as
an app **422**, because the client's axis is permanent-vs-transient and both are permanent
verdicts about app-side configuration — and stamps the body `refusal: "engine"`, because the
number alone is not the signal (see **The refusal class** below). Locked in: `isSpeakableText()`
tests **form**, never **script** (issue #169 — it used to hard-code LuxTTS'
`[A-Za-z\u00C0-\u024F\u4E00-\u9FFF]` coverage as an app-wide rule, which silently ate every
Cyrillic / kana / Hangul / Greek / Arabic reply: zero `/api/tts` requests, no verdict, no
`.tts-note`, on engines that advertise precisely those languages; the resilience path never even
fired). Only a chunk with **no letter at all** (`\p{L}`) is dropped with a console line and **no**
`/api/tts` request — fences, table rules, bare ellipses, timestamps, emoji lines, and non-ASCII
*digits* like `١٢٣٤`; any chunk carrying a letter of **any** script is sent and the **engine**
decides (accented Latin, mixed CJK/Latin and digits-beside-words stay voiceable, and a non-Latin
reply the engine truly cannot voice comes back as its 422 sentence on the note line); a 422
records a verdict against the **message that asked** (`ttsBrokenMessageIds`), drops that message's
queued sentences (the verdict is about the engine/persona pairing, not the sentence, and engines
like LuxTTS serialize synthesis, so each remaining sentence is a full synthesis slot), leaves
`isFetchingTTS` idle (a wedged fetch queue mutes every later reply), and appends exactly one
`.tts-note` carrying the engine's **own sentence** to that message's `.bubble-content` — never to
the `.message-row` itself, which is a flex row (avatar | content) where a direct child renders
beside the bubble; the clip-400-as-422 case is locked in too (the advice must reach the user, and
the client must stop re-paying a Whisper pass per sentence); a 5xx trips nothing and every later
sentence is still requested; **the verdict is keyed by message ID, never by "the current reply"**
— a synthesis is in flight for seconds, so a late 422 from responder A must not mute responder B
(whose "start" already reset the state) nor print A's reason on B's bubble; **an item with no
message ID condemns nobody** (issue #174 — `handleUnvoiceableVerdict` returns before recording a
verdict, dropping, or printing, and `dropQueuedSentencesOfMessage` guards its own splice, because
`item.messageId === null` matched *every* ID-less item in the queue, i.e. another responder's
pending sentences, while the note's own null-guard printed no explanation; the ID goes missing for
a whole turn at once — the `start` event either carries it or doesn't — so an unidentified reply
re-asks rather than guessing at an owner), **and the keying grep guard**
(`everyStaticScript_keysOnAMessageIdOnlyThroughIsKnownMessageIdOrBelongsToMessage`: no
`static/*.js` may gate an `if`/`while`/ternary on a bare message ID, nor compare two with a raw
`===` outside `belongsToMessage()` — single-line and line-break-split conditions both, with
self-checks that feed the guard the pre-#174 source lines and demand it flinch, and a behavioural
test that an unknown ID on either side matches nothing); **one refusal condemning the whole reply
is an accepted trade-off, and it is pinned rather than accidental** — the mixed-script cost of
that rule is locked in by
`processTTSRequests_onARefusedFirstSentenceOfAMixedReply_mutesTheRestOfThatReply` (a refused
sentence that lands *first* mutes its reply's voiceable siblings — audio the pre-#169 letter table
kept) and `processTTSRequests_onAMixedReplyWithTheRefusalLast_spokeTheRestAndStillPrintedOneNote`
(the reply plays and still carries the overstated `Voice unavailable for this reply` line). Both
drive a narrow engine stubbed by `engineThatRefuses()` — emulating one engine's phonemes is the
**stub's** job, `static/tts.js` stays script-blind — and a change that wants different behaviour
must argue with those two tests, not with a user report. The **"start"-event reset is driven with
streaming off too** (`handleSSEEvent_onStartEventInNonStreamingMode_stillClearsTheBreaker`):
`processAudioQueue` records verdicts into the same set and has no other clear site, so while the
reset sat inside the `ttsStreaming` guard the set grew for the whole session in the default
configuration; the harness's `fetchStub` routes are called with their own recorded request, which
is what lets a stub answer by content (`/api/tts` bodies are JSON: `JSON.parse(call.body).text`).
`fetchTTS` throws with `.status` + `.detail` (engine string verbatim, a FastAPI validation list
serialized, a non-JSON body degrading to `HTTP <status>`) while a 200 with no audio stays a plain
`null`; and the verdicts are cleared by the real "start" handler, never by a hand-call of
`resetTtsReplyState()`. The suite's two engine sentences are pinned **verbatim** and re-checked
against `../tts-serve/impl/server_luxTTS.py` when that checkout is present (a pre-merge copy
pinned a wording the merged server never shipped and stayed green — that is the drift this check
kills; the checkout must be at tts-serve ≥ 1.5-dev/PR #71, and the check says so loudly when it is
older).

## Raw ASGI harness (`raw_asgi_get`)

`raw_asgi_get` in `tests/conftest.py` drives the app through a hand-built scope shaped exactly
like uvicorn's (`asgi.spec_version: "2.3"`, decoded `path` + raw `raw_path`), because httpx
normalizes dot segments away — a traversal URL can only reach the handlers that way. Its
`receive()` must obey the server contract: one complete `http.request` message, then **wait until
the response's last `http.response.body` (`more_body` false) and only then return
`http.disconnect`**. A `receive()` that returns a body message immediately on *every* call hangs
the suite forever with no timeout and no error: on Starlette ≥ 1.x a `FileResponse` under ASGI
spec 2.4 streams the file in a sibling task while watching that channel, so it is never scheduled
and never sees a disconnect (on the old 0.4x it was a harmless no-op — `starlette` was floating
unpinned in `requirements.txt` when this appeared, which is why it surfaced out of nowhere; it is
pinned explicitly now, see the note there). Reporting the disconnect *early* is the quieter half
of the same bug: the transfer is cancelled mid-file and the truncated body still answers 200 (see
`test_raw_asgi_get_serves_a_file_larger_than_one_chunk`).

## Hang watchdog

`pytest.ini` sets pytest-timeout's `timeout = 30` (`pytest-timeout==2.4.0` in
`requirements-dev.txt`). The suite is offline and runs in a couple of seconds, so that number is a
deadlock detector, not a performance budget: an infinite spin inside a fake ASGI harness (or any
other accidental wait) now fails naming the test, instead of stalling the run with no output at
all. If one test ever legitimately needs longer, mark it individually with
`@pytest.mark.timeout(...)` rather than raising the global limit. Fallback on a venv that lacks
the plugin: `python -m pytest -o faulthandler_timeout=15` dumps the stuck stack trace to stderr.

## Expected warnings

a clean run is "all tests pass", even when the `warnings summary` contains this one third-party
warning. It comes from the pinned Starlette 1.10.0's own testclient (pulled in via the
`fastapi.testclient` import), not from app or test code: a `StarletteDeprecationWarning` that the
httpx-based testclient will one day be replaced by a new `httpx2` package. It is not harmful today
— the testclient works fine on httpx — so don't chase it and don't "fix" app/test code in
response. The eventual resolution, if it ever comes, is a future Starlette/httpx2 bump, not a code
change here. There used to be a *second* one, an `anyio.abc.BlockingPortal` alias deprecation
raised from inside `starlette/testclient.py`: that came from the pre-pin 0.46.x testclient and is
gone on 1.10.0. Re-count the expected warnings after any deliberate Starlette bump rather than
changing app/test code to match.

## Coverage map — pytest

- `test_config.py` (config models + YAML load/save, plus `TestAvatarSizeNameContract` —
  `app.config.AVATAR_SIZES` scraped against `templates/index.html`'s `<select>` and
  `static/state.js`, the one link `test_avatar_size.js` cannot check because it is plain Node) -
  `test_persona_store.py` (persona directory discovery: frontmatter, file ops, language/avatar
  helpers, memory-file append/purge/dedupe, YAML→dir migration) - `test_builtin.py` (the built-in
  `add_memory` tool: registry, availability gating, save/error paths) - `test_models.py` (API
  request/response models, plus `TestJsFixtureModelContract` — the plain-Node suites' hand-built
  API payloads are scraped out of `tests/test_*.js` and compared, in **both** directions, to the
  live `model_fields` of whatever `app/models.py` class each fixture's own docstring claims it to
  be: a fixture missing a new field *and* a fixture carrying one the server never sends are both
  failures. Nothing hand-lists a fixture, a file, or a field, and a fence test fails if a file
  still mentions `app/models.py` after its comment stopped being recognisable — a fixture that
  lies about the payload is worse than a thin one, because the next test written against it reads
  a field no browser ever receives) - `test_persistence.py` (disk persistence + audio staging,
  incl. the **clip-name shape allowlist** of `is_serveable_audio_filename`: a room's
  `history.json` and the `history.tmp` that a killed history write leaves behind are both
  join-safe and must be refused by *name shape* (issue #170 — a `value != "history.json"` denylist
  served the transcript's own crash residue), while every name the two filename writers produce
  stays serveable whatever container the client's MIME type implies — an extension table would
  silently mute real recordings; its extension class is asserted to *be* the imported
  `mime.EXTENSION_SAFE_RE_CLASS`, never a re-typed copy, and the blank-`message_id` 422 in the
  upload endpoint is pinned as load-bearing for the allowlist's non-empty base segment; the
  staged-name half **pins the random `hex8`** via `pin_staged_audio_hex()` — an all-decimal-digits
  hex (`_pending_65498223.wav`) parses as clip-shaped about 2.3% of the time, so the 422 rather
  than the name rule is what makes a blank-ID recording impossible, and that boundary is asserted,
  not sampled) - `test_mime.py` (the shared deterministic MIME→extension helper in
  `app/services/mime.py`: the rule table, the never-consult-the-OS-mime-database invariant — the
  macOS `.weba` bug class — and the exported `EXTENSION_SAFE_CHARS`/`EXTENSION_SAFE_RE_CLASS`
  alphabet that `app/persistence.py`'s clip allowlist imports: the sanitizer, the char set and the
  regex class are one fact in three clothes and must not drift, and the sanitizer is pinned to
  have **no** "extension starts alphanumeric" rule) - `test_session_manager.py` - `test_llm.py`
  (SSE parsing + agentic tool loop incl. the mid-stream abort retry/`LLMStreamAborted` + the LLM
  API key header + the `http://` cleartext warning) - `test_llm_auth.py` (LLM API key resolution:
  env-var/file priority, the `llm_api_key = <value>` file format, lazy load, the never-logged
  invariant) - `test_mcp_client.py` - `test_tool_registry.py` - `test_tts_stt_clients.py` -
  `test_tts_fixtures.py` (the two copies of the four capabilities snapshots — pytest's
  `tests/factories.py` vs the plain-Node `tests/fixtures/*.json` — must not drift; re-copy both
  from tts-serve in the same commit) - `test_chat_sse.py` (the `/api/chat` SSE endpoint — LLM
  stubbed, selection/persistence/echo/tool events for real) - `test_main.py` - `test_docs.py` (the
  AGENTS.md API endpoints table must match the routes actually registered on the app — run it
  after adding/removing endpoints and update the table) - `test_yaml_io.py` (the YAML-on-disk
  chokepoint — issue #166's Windows ANSI-codepage bug class: UTF-8 pinned on both sides of every
  config read/write, `safe_dump`, atomic temp-file-plus-`os.replace` saves that can never leave a
  truncated `settings.yaml` behind, plus the project-wide AST guards that fail if any
  `open()`/`read_text()`/`write_text()` in `app/` omits `encoding=` or if a `.yaml` path is opened
  outside the helper. The `ansi_codepage_io_default` fixture in `tests/conftest.py` is what makes
  this verifiable on a Linux/macOS runner: it injects `cp1252` as the default text encoding the
  way a Western Windows install has it, binary modes passed through untouched), one
  `test_routers_*.py` per API router - `test_playback_settings.py` (the playback transport
  settings of docs/spec-play-playback-comprehensive.md, R5/R6: `PlaybackConfig` defaults OFF so
  pre-feature single-item replay is byte for byte unchanged, the PUT → `settings.yaml` → GET
  round-trip through the existing mechanism, and the section contract — an ABSENT `playback`
  section keeps current values (the Servers dialog and older clients can never wipe it) while a
  SENT one fully replaces its two keys. The frontend half is `test_playback_state.js`)

- one `test_routers_*.py` per API router

## Coverage map — frontend suites (plain Node, not collected by pytest)

- `test_persona_form.js` (plain Node, **not** part of pytest — see below: the persona editor form
  logic + the editor list's avatar bubbles in `static/persona.js`) - `test_persona_picker.js`
  (plain Node, **not** part of pytest — see below: the persona picker modal's avatar bubbles in
  `static/chatrooms.js`) - `test_avatar_size.js` (plain Node, **not** part of pytest: the
  chat-bubble avatar size option — `applyAvatarSize()`/`normalizeAvatarSize()` in
  `static/utils.js`, the `gsf-avatar-size` load/save wiring in `static/gen-settings.js`, and the
  **three-file contract** between `AVATAR_SIZES` in `app/config.py`, the `<select>` scraped out of
  `templates/index.html`, and the `body[data-avatar-size="…"]` rules in `static/style.css`. Both
  drift directions are checked (a selectable name with no CSS rule renders at the default size
  with no explanation; a CSS rule nobody can select is dead code) and *neither* list is
  hand-written in the test — the option list is scraped, with a self-check that the scraper found
  the `<select>` at all. It pins `medium` to the pre-feature pixels (64px, 1.5rem, and the
  assistant row's 12px gap — now the `--bubble-avatar-*` `:root` tokens, so an `avatar_size`-less
  settings.yaml renders unchanged), requires `.bubble-avatar` to size from those tokens and never
  from hard-coded px, normalizes every unknown size (older server payload, hand-edited yaml,
  tampered `<select>`) to `medium` and never launders the junk back into the save payload, and
  guards that `utils.js` is the only writer of `body.dataset.avatarSize` while no `static/*.js`
  may compare a raw size string (that guard's own name list is scraped, never typed, so the newest
  size is guarded the day it appears; and the scraped options must form an **ascending pixel
  ladder in modal order** — a fifth size at the wrong px, or between the wrong neighbours, is
  otherwise selectable, styled, and not-a-copy-of-medium, i.e. green everywhere while it shrinks
  the avatar)) - `test_voice_badge.js` (plain Node, **not** part of pytest: the sidebar's 🔇 "will
  be silent" badge — `personaVoiceBlock()` in `static/utils.js` over the persona presence flags ×
  the engine's `reference_text_required`, `renderPersonaList()` in `static/persona.js` incl. the
  tooltip that says *which* half to fix, and `refreshPersonaSidebar()`/`currentRoomPersonas()` in
  `static/chatrooms.js`: the repaint after `/api/tts/health` resolves must add the badge **with
  zero network traffic** (no session re-POST) and must keep the room filter + remove-button rule
  identical to a room switch. Also locked here: the badge **survives** a stale `avatar_image` flag
  — 🔇 and the avatar `<img>` are siblings in the one `.persona-avatar` bubble, the badge is
  appended *before* the image 404s (the image load is async), and the avatar fallback may delete
  only its own image. That test means anything only because this harness's DOM stub models the
  real rule that **assigning `textContent` replaces every child element**, so a self-check test
  pins the stub rule itself
  (`harness_textContentAssignment_replacesEveryChildNode_theWayTheRealDomDoes`) — without it the
  badge test is vacuously green) - `test_tts_settings.js` (plain Node, **not** part of pytest: the
  dynamic TTS parameter section in `static/tts-params.js` + the TTS wiring in
  `static/settings.js`) - `test_llm_api_key_ui.js` (plain Node, **not** part of pytest: the
  UI-managed LLM API key wiring in `static/settings.js` — the status-endpoint load on open, the
  password input that is never pre-filled, the `{configured, source}`-only status line (a
  payload `value` field would never be rendered), the Clear-button visibility rules (hidden for
  no-key and env source, shown for a file key), the save path (trimmed key PUT through the
  dedicated endpoint only when non-blank, never riding `PUT /api/settings`), and the immediate
  DELETE) - `test_speaking_highlight.js` (plain Node, **not** part of pytest: the
  speaking-bubble highlight — the playback queues in `static/tts.js` +
  `setSpeakingHighlight`/`playPersistedAudio` in `static/chat.js`) - `test_tts_resilience.js`
  (plain Node, **not** part of pytest: the streaming TTS client's resilience to an engine that
  refuses to speak — the letter-only `isSpeakableText()` pre-filter (form, never script — issue
  #169), the per-message `ttsBrokenMessageIds` verdict set (incl. the late-422-from-responder-A
  race), the `.status`/`.detail` error surface of `fetchTTS`, the `.tts-note` line anchored on
  `.bubble-content`, the **refusal-class** rule that the breaker trips on `err.refusal` and never
  on a status code (issue #173 — incl. the two grep guards: no status comparison in
  `static/tts.js`, no 422 special-case in any other `static/*.js`, and every
  `handleUnvoiceableVerdict` call site behind `isVoiceVerdict(err)`), the cross-check that this
  file's `REFUSAL_*` fixtures still match the constants in `app/routers/tts.py`, and the verbatim
  tts-serve sentence check, all in `static/tts.js`, with the verdict reset pinned through the real
  `handleSSEEvent("start")` in `static/chat.js`) - `test_sentence_split.js` (plain Node, **not**
  part of pytest: the streaming-TTS sentence splitter
  `extractSentences`/`isSentenceEnd`/`accumulateForTTS` in `static/tts.js` — a "." after a listed
  title/abbreviation, initials or a dotted form, a numbered-list marker, or inside a decimal never
  splits; a line break always ends a chunk; closing quotes/brackets stay with their sentence; CJK
  。！？ split; and every case is also fed one character at a time through the real
  `accumulateForTTS()` to prove token boundaries never change where a split happens) -
  `test_message_id.js` (plain Node, **not** part of pytest: `generateMessageId()` in
  `static/utils.js` — uses `crypto.randomUUID()` in a secure context, falls back to valid, unique
  v4 UUIDs from `crypto.getRandomValues()` where `randomUUID` is undefined (the app reached over
  plain HTTP by IP/hostname), and no file in `static/` calls `crypto.randomUUID()` directly) -
  `test_stop_button.js` (plain Node, **not** part of pytest: the top-bar stop button — a temporary
  "mute" over the playback queues: the button tracks the `activeAudioSources` set and is enabled
  exactly while some source plays, stop halts every active source and disables the button
  *immediately* (before the async `onended` fires), muted items are still fetched and persisted
  with their replay buttons but never play (both the non-streaming queue and the streaming
  sentence pipeline; the TTS fetch pipeline itself is untouched), and the mute is cleared by the
  next user prompt (exercised through the real `sendMessage()` with a stubbed SSE stream) or a
  manual replay click — an item whose playback start falls after the lift plays normally) -
  `test_tts_cancel_on_stop.js` (plain Node, **not** part of pytest: the cancel-TTS-on-stop
  option — `cancelTtsGenerationForCurrentReply()` in `static/tts.js`: with
  `tts.cancel_generation_on_stop` ON, stop drops the stopped reply's queued sentences from all
  three pipeline queues (other responders survive — the `belongsToMessage` rule), aborts its
  in-flight `/api/tts` fetches through the per-message `ttsFetchAborts` registry (the
  "AbortError" settles clean: no retry, no verdict note, no dangling replay button, and settled
  fetches leave the registry), and the enqueue gate keeps post-cancel sentences off the wire —
  while the gate needs BOTH the flag and the mute (the setting alone never gates a session's
  first reply), the cancellation is not sticky (the real `sendMessage()` lifts it; arrived audio
  stays persisted and replayable), and with the option OFF nothing changes: no fetch ever
  carries an `AbortSignal` and later sentences still fetch + persist (the mute-only stop).
  The server half — `/api/tts` cancelling its synthesis task when the client disconnects —
  lives in `tests/test_tts_cancel_on_stop.py`) -
  `test_copy_button.js` (plain Node, **not** part of pytest: the per-message copy button —
  `addMessageActionButtons`/`copyableTextOf`/`copyMessageText`/`flashCopyButton`/`getAudioContainer`
  in `static/chat.js` plus `copyTextToClipboard` in `static/utils.js`: copy and delete are
  siblings inside ONE `.message-actions` wrapper, which is the last child of the row's content
  container (both containers are column flex boxes, so two bare buttons stack vertically instead
  of sitting "in the same row" as the issue requires), every render path gets exactly one copy +
  one delete button, the copy button is live on a streaming row while delete stays disabled, the
  copied payload is the bubble text only (persona name / tool chips / replay buttons live outside
  `.bubble`; the `[Error: ...]` trailer IS copied because it is on screen), an empty bubble is
  never copied (a loading placeholder IS a `.bubble`, and writing `""` would wipe the user's
  clipboard), the button flashes ✅/❌ and reverts — a second click is not reverted early by the
  older timer — and `getAudioContainer()` must anchor `.message-audio` on the `.message-actions`
  WRAPPER: `insertBefore` needs a direct child, and anchoring on the nested delete button throws
  `NotFoundError` inside unawaited fetch chains whose catch blames persistence, killing every live
  replay button. Clipboard access is guarded the way `crypto.randomUUID()` is:
  `navigator.clipboard` is undefined over plain HTTP by IP/hostname, so the only sanctioned path
  is `copyTextToClipboard()` (execCommand fallback), and the grep guard fails any direct use.
  NOTE: this suite's DOM stub throws `NotFoundError` for a non-child `insertBefore` reference —
  the other harnesses' stubs silently append instead, which is exactly why that regression class
  is invisible to them.) - `test_modal_backdrop.js` (plain Node, **not** part of pytest: closing
  every backdrop-closable modal by clicking its dark backdrop — `installBackdropClose()` in
  `static/utils.js` + the overlay wiring in `static/persona.js` / `chatrooms.js` / `settings.js` /
  `gen-settings.js`. A press that STARTS on a form control and ENDS on the backdrop must never
  close the modal, and neither may its mirror (press on the backdrop, release inside the modal
  box); a genuine backdrop click (both ends on the backdrop) still closes every one of them; and
  the pair must be a **main-button** pair — a middle- or right-button backdrop press never closes
  (issue #172) while a left click afterwards still does, and a non-main press also disarms a stale
  arming. The harness models the browser's `click` retargeting **and** `MouseEvent.button`
  (`press()` takes `button = 0/1/2` and dispatches `click`/`auxclick`/`contextmenu` accordingly) —
  it dispatches `click` on the nearest common ancestor of the mousedown/mouseup pair (with parent
  chains wired on the fake elements), and a self-check test installs the old naive handler to
  prove the harness would actually catch the bug. Plus a grep guard over **every** module in
  `static/`: none may register an `Overlay.addEventListener("click", ...)` backdrop handler again,
  and a behavioural check asserts each overlay in the template really does end up with the
  press-pair listeners and no `click` listener. The modal list itself is **derived from
  `templates/index.html`** at run time — never a hand-written table or count, which is exactly how
  "six modals" outlived a seventh — so a new modal gets every backdrop test automatically, while a
  modal added *without* its `installBackdropClose()` wiring fails the suite naming its element id
  (the scraper that builds the list has its own self-check test, because a scraper returning
  nothing would make the per-modal loops vacuously green).) - `test_playback_state.js` (plain Node,
  **not** part of pytest: the playback transport state machine of
  docs/spec-play-playback-comprehensive.md — `static/state.js` + `static/tts.js`. ONE active
  transport at a time (phase/mode/messageId/items/index/session, every start or cancel bumping
  `session` so a new message takes over atomically); R2 pause as `AudioContext.suspend()` — the
  frozen clock is what freezes playback, so the SAME item resumes at the SAME offset (the fake
  audio context defers `onended` while suspended and flushes on resume, modelling exactly that);
  the R2 bindings (Stop clears the paused state *before* the freeze lifts — never "resume then
  stops"; a new user prompt and a replay click also clear it; pause never sets the stop mute);
  the R1 illuminator (exactly one button lit per current item, an ownership token stopping a
  late-ending playback from darkening a newer one, and a button injected mid-sentence lit only if
  that sentence is current); retirement of the live transport only when its message has
  drained AND nothing more can arrive; and selection precedence for replay clicks
  (docs/BUG-refresh-sequence-restart.md: OFF/OFF = single-item replay, every sequence-starting
  settings combination begins AT the clicked item — a settings-combination matrix, the
  clickedIndex computation, and the chat.js four-site wiring contract are all locked). The
  backend half is `test_playback_settings.py`.)

Each of these runs standalone: `node tests/test_<name>.js` (Node 20+, no npm packages, no
network). Every suite carries a header comment listing the invariants it locks; that header, not
this list, is the detail of record.
