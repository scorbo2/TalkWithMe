# TalkWithMe — Agent Instructions

## Run the app

```bash
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
deactivate
```

Requires a locally running **llama.cpp** server with an OpenAI-compatible API (or any
OpenAI-compatible LLM, local or remote). TTS and STT servers are optional. Open
`http://localhost:8000` in a browser.

A remote LLM that needs an API key is supported: set the `TALKWITHME_LLM_API_KEY` env var or
create an `llm_api_key` file in the project root (copy `llm_api_key.example`) — see the README
"LLM API key (remote LLMs)" section. The key is never in `settings.yaml`, never in the UI, and
never logged.

## Where the documentation lives

| File | Holds | Read it when |
|---|---|---|
| `AGENTS.md` (this file) | **Rules, invariants, and gotchas** an agent must obey while changing the code | always |
| `README.md` | User-facing behaviour and setup, written for users rather than maintainers | the change is user-visible |
| `docs/testing.md` | Test architecture, the coverage map, harness design and its invariants | adding/changing tests, or debugging a suite |
| `docs/feature_*.md` | Design rationale for one feature, including the bug narrative and the trade-offs that were argued | touching that feature |
| `docs/helper_*.md` | Same, for shared helpers (`mime.py`) | touching that helper |
| each test module's header comment / docstring | The invariants **that suite** locks, in its own words | before changing it |

**Keep this file short.** It is instructions, not a changelog, and every paragraph
here is paid for by every future task. When you finish a change:

- Add the **rule**, the guard test's name, and a link to the feature doc. A few sentences, not the
  story. - The **bug narrative** ("the old code did X and silently deleted Y") belongs in the PR
  description and the feature doc — the commit is immutable, this file is not. - **User-visible
  behaviour** goes to `README.md`; keep only the contract half here (yaml-only fields,
  display-only flags, which status code answers what). - A new `tests/test_*.js` suite adds **one
  row** to the "Which change requires which Node suite" table and **one entry** in
  `docs/testing.md`. Nothing else here. - If a section here starts duplicating a doc, cut the copy
  here and link. The hand-maintained mirror is what drifts (and has: two lists of the same
  feature's guarded functions in one file once disagreed).

Feature docs worth knowing about before touching their area: `docs/feature_tts_voice_verdict.md` +
`docs/feature_tts_client_resilience.md` (the TTS refusal class and what the browser does with it),
`docs/feature_tts_transcript_requirement.md` (persona axis vs engine axis),
`docs/feature_modal_backdrop_close.md`, `docs/feature_copy_button.md`,
`docs/feature_avatar_size.md`, `docs/feature_persistence_path_safety.md` (path traversal + the
clip-name allowlist), `docs/feature_mcp_support.md`, `docs/feature_persona_memory.md`,
`docs/feature_persona_autodiscovery.md`, `docs/feature_echo_chamber.md`,
`docs/feature_stop_button.md`, `docs/feature_speaking_highlight.md`,
`docs/helper_mime_to_extension.md`. Older `docs/feature_*.md` are the original implementation
plans — useful for "why is it shaped like this", not authoritative on current behaviour.
The binding implementation spec for the play & playback comprehensive feature (transport
buttons, per-item illuminator, playback settings) is `docs/spec-play-playback-comprehensive.md`
— requirements R1–R8, definitions §2, evidence gates §6.

## Testing — pytest, fully offline

```bash
source .venv/bin/activate
pip install -r requirements-dev.txt
python -m pytest # config in pytest.ini
deactivate
```

Frontend suites are plain Node 20+, standalone, and deliberately **not** collected by pytest
(which must stay runnable with nothing but Python installed): `node tests/test_<name>.js`. See
`docs/testing.md` for the coverage map, the harness design, and each suite's invariants.

- **Hermetic.** No servers, no network: every external HTTP endpoint (LLM, TTS, STT, MCP) is faked
  via `tests/factories.py` (fake `httpx.AsyncClient`s, config factories, SSE helpers). It must run
  — and pass — with nothing but Python installed. - **Isolation.** `tests/conftest.py` has an
  autouse fixture that re-points every module-level app global at per-test `tmp_path` state, so
  real `settings.yaml` / `Personas/` / `chatrooms.yaml` / `chatrooms/` / `llm_api_key` data is
  never read or written. **If you add a new module-level global to the app, add it to that
  fixture** — otherwise the test that depends on it passes only by accident (and the LLM API key
  cache can leak a developer's real key into another test). The full list of patched globals, and
  why the persistence root needs patching twice, is in `docs/testing.md`. - **Lifespan.** The
  `client` fixture uses `TestClient` *without* the startup lifespan, because the lifespan re-reads
  the real YAML files (clobbering test caches) and attempts MCP discovery. Tests that exercise the
  lifespan build a local `TestClient` in a `with` block with monkeypatched `load_*`/`load_tools`
  (see `tests/test_main.py`). - **Path traversal needs the raw ASGI harness.** httpx normalizes
  dot segments away, so `raw_asgi_get` in `tests/conftest.py` is the only way to drive the
  traversal handlers. Its `receive()` must emit one complete `http.request` and then **wait for
  the response's last `http.response.body` before reporting a disconnect** — returning a body
  eagerly hangs the suite forever, and reporting the disconnect early truncates the file while
  still answering 200. Details: `docs/testing.md`. - **Hang watchdog.** `pytest.ini` sets
  pytest-timeout's `timeout = 30`; the suite runs in seconds, so that number is a deadlock
  detector, not a performance budget. If one test legitimately needs longer, mark it with
  `@pytest.mark.timeout(...)` rather than raising the global limit.

### Rules

- Every code change must be followed by a clean `.venv/bin/python -m pytest` run, all green, no
  skips. A change to anything in the table below **additionally** requires the named Node suite(s)
  to be green. New functionality or API endpoints require new tests in the matching `test_*.py`
  file before the change is complete. - API tests use the `client` fixture + config caches
  (re-point `app.config._settings_cache` / `_personas_cache` / `_chatrooms_cache` via
  `monkeypatch`); router-level stubs are applied at the router's **import site** (e.g.
  `app.routers.chat.stream_chat`), since routers import service functions by name. - Every fake
  response in `tests/factories.py` must attach an `httpx.Request` before returning: httpx
  0.24–0.28 raises `RuntimeError` from `response.url` / `raise_for_status()` when none is
  attached, and the public `.request` *getter* itself raises (check the private
  `response._request` attribute instead). - A clean run may still print **one** third-party
  `StarletteDeprecationWarning` from the pinned Starlette's own testclient (via
  `fastapi.testclient`). It is not app or test code, it is not harmful today, and it is not to be
  "fixed" here — re-count expected warnings after a deliberate Starlette bump instead.

### Which change requires which Node suite

| You changed | must also run |
|---|---|
| `static/persona.js` (editor form logic, editor-list avatar bubbles) | `node tests/test_persona_form.js` |
| `renderPersonaPickerList()` in `static/chatrooms.js` | `node tests/test_persona_picker.js` |
| `renderPersonaAvatar()` / `replaceAvatarImageWithInitial()` in `static/utils.js` (the shared avatar bubble) | `node tests/test_voice_badge.js` **and** `node tests/test_persona_form.js`, plus `node tests/test_persona_picker.js` if its *rendering* (not its cleanup) changed |
| `static/tts-params.js`, the TTS wiring in `static/settings.js`, or the capabilities fixtures | `node tests/test_tts_settings.js` |
| the UI-managed LLM API key wiring (`loadLlmApiKeyStatus`/`renderLlmApiKeyStatus`/`clearLlmApiKey` and the key save path in `static/settings.js`, the `sfLlmApiKey*` refs in `static/state.js`, the key field in `templates/index.html`) | `node tests/test_llm_api_key_ui.js` |
| the playback queues in `static/tts.js`, or `setSpeakingHighlight`/`beginSpeaking`/`endSpeaking`/`playPersistedAudio` in `static/chat.js` | `node tests/test_speaking_highlight.js` |
| the stop button (`stopAudioPlayback`/`stopAllAudioSources`/`updateStopButtonUI`/`playAudioSource` in `static/tts.js`), or the mute clearing in `sendMessage`/`playPersistedAudio` (`static/chat.js`) | `node tests/test_stop_button.js` |
| cancel-TTS-on-stop — `cancelTtsGenerationForCurrentReply`/`hadPendingTtsWork`/`noteTtsCancelledForReply`/`ttsFetchAborts` in `static/tts.js`, the `ttsCancelOnStop` gate in `static/app.js`/`static/settings.js`/`static/state.js`, the `cancel_generation_on_stop` setting in `app/models.py`/`app/config.py`, or the `/api/tts` client-disconnect guard in `app/routers/tts.py` | `node tests/test_tts_cancel_on_stop.js` |
| playback comprehensive — the playback state machine (playbackState, sequence navigation, pause/resume, illuminator) in `static/tts.js`, the header transport buttons in `templates/index.html`, the `playbackRestartFullSequence`/`playbackResumeFromSelection` flags in `static/state.js`, or the `playback` settings in `app/config.py`/`app/models.py`/`app/routers/settings.py` | `node tests/test_playback_state.js` |
| the sentence splitter (`extractSentences`/`isSentenceEnd`/`accumulateForTTS`, `NON_TERMINAL_ABBREVIATIONS`/`SENTENCE_BOUNDARY_RE` in `static/tts.js`) | `node tests/test_sentence_split.js` |
| `generateMessageId()` in `static/utils.js`, or any new code that creates message IDs | `node tests/test_message_id.js` |
| the per-message action buttons / live audio-button injection (`addMessageActionButtons`/`copyableTextOf`/`copyMessageText`/`flashCopyButton`/`getAudioContainer`/`addAudioButtonTo*Message` in `static/chat.js`, `copyTextToClipboard`/`legacyCopyToClipboard` in `utils.js`, `.message-actions`/`.message-copy-btn` in `style.css`) | `node tests/test_copy_button.js` |
| the streaming-TTS resilience paths (`isSpeakableText`/`enqueueStreamingTTS`/`processTTSRequests`/`processAudioQueue`/`handleUnvoiceableVerdict`/`dropQueuedSentencesOfMessage`/`noteTtsUnavailableForReply`/`resetTtsReplyState`/`fetchTTS`/`readTtsErrorBody`/`ttsRequestError`/`isVoiceVerdict` in `static/tts.js`, `ttsBrokenMessageIds` in `state.js`, the "start"-event reset in `chat.js`, `.tts-note` in `style.css`, the content-vs-shape 422 discrimination in `app/services/tts_client.py`, or `ENGINE_REFUSAL_STATUSES`/`REFUSAL_ENGINE`/`REFUSAL_PERSONA_FILES`/`_failure_body`/`_voice_verdict_refusal` in `app/routers/tts.py`) | `node tests/test_tts_resilience.js` |
| **how a message ID is gated or compared in any `static/*.js`** (a new keyed site must ask `isKnownMessageId()` / `belongsToMessage()`) | `node tests/test_tts_resilience.js` |
| `installBackdropClose()` in `static/utils.js` or its call sites in `persona.js`/`chatrooms.js`/`settings.js`/`gen-settings.js` | `node tests/test_modal_backdrop.js` |
| the avatar-size feature (`applyAvatarSize`/`normalizeAvatarSize` in `utils.js`, `avatarSize`/`AVATAR_SIZES`/`DEFAULT_AVATAR_SIZE` in `state.js`, the `gsf-avatar-size` wiring in `gen-settings.js`, the boot apply in `loadGeneralSettings()` (`app.js`) or post-save resync (`settings.js`), `avatar_size` on the general-settings models + `AVATAR_SIZES` in `app/config.py`, `--bubble-avatar-*` / `body[data-avatar-size]` in `style.css`) | `node tests/test_avatar_size.js` |
| the sidebar mute badge (`personaVoiceBlock()` in `utils.js`, the badge block in `renderPersonaList` (`persona.js`), `currentRoomPersonas()`/`refreshPersonaSidebar()`/`applyChatRoomFilter()` (`chatrooms.js`), `ttsReferenceTextRequired` in `state.js`, `checkTTSHealth()` in `app.js`) | `node tests/test_voice_badge.js` |
| a `tests/test_*.js` fixture that claims an `app/models.py` shape | `pytest tests/test_models.py -k JsFixture` |

## Config — YAML files + a persona directory, cached at startup

| Source | Purpose |
|--------|---------|
| `settings.yaml` | LLM, TTS, STT endpoints and parameters, general chat parameters, MCP server list. `general.personas_directory` (default `Personas`) names the persona directory — **yaml-only**, no API/UI field. This file may not exist; code handles gracefully. |
| `Personas/` (one directory per persona) | Persona definitions — the single source of truth. See **Persona storage** below |
| `personas.yaml` | **Legacy only** (pre-directory user data). If present (and no `Personas/` dir), it is migrated to directories once at startup, then renamed to `personas.yaml.bak` and ignored forever. Takes precedence over the example template. Not tracked in git |
| `personas.yaml.example` | **Tracked template** holding the two stock example personas (Alex, Luna). When no `Personas/` dir exists at startup, it is seeded into the directory — read-only: never renamed, modified, or deleted (no `.bak`) |
| `chatrooms.yaml` | Chat room groupings + the `default` room's echo chamber flag (`default_echo_chamber`, top-level key, default false) (may not exist; code handles gracefully) |

All three are loaded once at startup and cached as module-level globals in `app/config.py`. **All
YAML file I/O goes through `app/services/yaml_io.py`** (`load_yaml_file` / `save_yaml_file`) —
never `open()` a config file in a loader or router. The helper pins `encoding="utf-8"` explicitly
(the interpreter default is *locale*-derived: UTF-8 on Linux/macOS by luck, the ANSI codepage on
Windows, where these files silently mojibake — "Björk" → "BjÃ¶rk" — or raise on either side of the
round-trip; see issue #166) and writes atomically (sibling `.tmp` + `os.replace`, so a
serialization failure can never truncate `settings.yaml` mid-dump the way `open(target, "w")`
did). It uses `safe_dump`: everything written is `model_dump()` output, and `yaml.dump` would
happily emit `!!python/object` tags that our own `safe_load` refuses to read. In request handlers,
**always use** `get_settings()`, `get_personas()`, `get_chatrooms()` — never call `load_*()`
directly. To force a re-read of all three files, call `app.config.reload_all()`. **Caveat:**
`reload_all()` does NOT re-run MCP tool discovery — the tool cache in
`app/services/tool_registry.py` is built once at startup. Changes to the `mcp:` section of
settings.yaml require a full app restart.

## Persona storage

Personas live in `Personas/<Name>/` (directory = `sanitize_persona_dirname(name)`; name may
differ, e.g. `O'Brien` → `OBrien`). All file I/O lives in `app/services/persona_store.py`
(framework-agnostic; routers and config import from there).

Per-persona files:

| File | Content | Notes |
|------|---------|-------|
| `prompt.md` | YAML frontmatter (`description`, `router_hints`, `avatar_color`, `allow_tool_calls`, `memory_size`) + system prompt body | `name` is stored only when it differs from the directory name; parsed/serialized by `parse_frontmatter()` / `build_prompt_md()`. `memory_size` (0–16384 bytes, default 8192) is the persona's memory budget — `0` disables memories; an invalid/out-of-range value warns and falls back to the default. Malformed frontmatter degrades the whole file to the prompt body with a warning — never a crash |
| `memories.txt` | One memory per line (newlines inside a memory are flattened) | Persistent memory for the persona, written by the built-in `add_memory` tool and purged oldest-first when the file exceeds `memory_size`. Absent = no memories yet |
| `language.txt` | Single line: reference-audio language code | Absent → `en` (with warning) |
| `ref.wav` | TTS reference audio | Fixed filename — never user-chosen |
| `ref.txt` | Transcript of `ref.wav` | Whether an engine needs it is a property of the **TTS server**, never of the persona — see **TTS and STT are independent**. Blank/whitespace-only = no transcript |
| `image.<ext>` | Avatar (png/jpg/jpeg/gif/webp) | One per persona; the editor's "replace image" uploads a new file and deletes the old one |

Startup decision matrix in `app/config.py::load_personas()` (lazy-imports `persona_store` to dodge a cycle):

| `personas.yaml` | `Personas/` dir | Behaviour |
|-----------------|-----------------|-----------|
| yes | no | **Migrate** the legacy YAML (see below); the example template is ignored |
| yes | yes | Skip the legacy YAML with a warning (dir wins); both files kept on disk |
| no | no | **Seed** from the tracked `personas.yaml.example` (see below) — or, if that file was deleted, create the (empty) dir, warn, and start with an empty persona list |
| no | yes | Scan; the example template (if present) is silently ignored — an existing-but-empty dir is NOT re-seeded, so deleting every persona does not resurrect the examples |

**Migration** (`persona_store.migrate_from_legacy_yaml()`): converts the old schema to per-persona
directories. Each persona gets a `prompt.md` (frontmatter + system prompt) and `language.txt`, and
the files referenced by its `avatar_image` / `reference_audio` / `reference_audio_transcript`
**paths** are copied in as `image<ext>` / `ref.wav` / `ref.txt`. With `backup=True` (a user's
legacy `personas.yaml`) success → the YAML is renamed to `personas.yaml.bak` so it never
re-migrates. With `backup=False` (the tracked `personas.yaml.example` seed) the template is
consumed **read-only**: never renamed, modified, or deleted, and it is used only when no
`Personas/` directory exists at all. **Fatal** error (malformed YAML, unwritable directory, disk
full) → raise `PersonaMigrationError` with the source file left **untouched** and the partially
created `Personas/` directory removed best-effort, so the next startup retries cleanly. **Minor**
error (a referenced file missing, unreadable, or the wrong format — e.g. a non-wav
`reference_audio`) → logged, that file skipped, migration continues. The source file is the truth
until the migration (or rename) completes.

**Rename moves the directory (when safe).** A persona *name* change rewrites the `prompt.md`
`name:` field AND moves the directory to `sanitize_persona_dirname(new_name)` — unless that name
is empty or the target directory already exists (`sanitize_persona_dirname()` is **not
injective**: `O'Brien` and `O*Brien` collide), in which case the directory is kept and the
frontmatter `name:` preserves the identity. The move is best-effort and happens after the field
writes; a skipped or failed rename still saves. A plain save (no name change) never moves a
directory; deleting a persona deletes the directory. `GET /api/personas` returns raw
directory/creation order **on purpose** — sorting is a frontend concern (see **Persona list
ordering**). See `docs/feature_persona_autodiscovery.md`.

## Architecture

- **Backend**: FastAPI. Entry point: `app/main.py`. Routers in `app/routers/`, external service
  clients in `app/services/`. - **Session**: Single global `session` singleton in
  `app/session.py`. Intentional — this is a single-user app. No auth, no database — the
  `chatrooms/` directory is the only persistent storage. Tracks `current_room` and persists
  messages to disk automatically. `session.build_llm_messages()` constructs the per-call LLM
  payload: the responding persona's system prompt, then history remapped so user messages stay
  `user`, the responder's own messages stay `assistant`, and *other personas'* messages are
  re-mapped to `user` with a `[Name]: <text>` prefix (consecutive `assistant` messages are
  rejected by many LLMs, and the remap stops the model treating another persona's words as its
  own). When the sliced history contains prefixed messages it also appends `_ANTI_MIMICRY_NOTE`,
  because small models otherwise begin their own replies by parroting the prefix and the app
  persists it where it compounds turn after turn. History is optionally capped at the last
  `general.max_turns_for_context` entries (default 6). See `docs/feature_persona_to_persona.md`. -
  **Persistence**: Per-room JSON + audio files under `chatrooms/<room>/`. Handled by
  `app/persistence.py` (framework-agnostic) and `app/routers/persistence.py` (audio upload/serving
  endpoints). Created lazily on first write. - **MIME→extension helper**:
  `app/services/mime.py::mime_to_extension()` is the single, deterministic MIME → extension
  implementation, shared by `app/persistence.py` (dotted on-disk clip names, via
  `_audio_file_extension`) and `app/services/stt_client.py` (the multipart part name). **Never
  call `mimetypes.guess_extension()`** — it answers from the host OS's mime database, which
  differs per platform. If you need a file extension from a MIME type, use this helper, and
  **import** its exported `EXTENSION_SAFE_CHARS`/`EXTENSION_SAFE_RE_CLASS` rather than re-typing
  them (`app/persistence.py`'s clip allowlist does). See `docs/helper_mime_to_extension.md`. -
  **MCP tools**: `app/services/mcp_client.py` speaks MCP (JSON-RPC 2.0 over Streamable HTTP,
  protocol 2025-03-26) with a *stateless, per-call* session — `initialize` runs on every
  discovery/call. `app/services/tool_registry.py` caches the discovered tools **once at startup**
  (called from `app/main.py`'s lifespan), mapping tool name → server (first listed server wins a
  duplicate name); the cache is NOT refreshed by `reload_all()`, so an `mcp:` change needs a full
  restart. `mcp:` is **yaml-only** (no UI, no API field), so `update_settings` in
  `app/routers/settings.py` must copy it over from the current cache or a UI save wipes it.
  **Per-persona access control**: `MCPServerConfig.allowed_personas` (empty = open to all; a bare
  `allowed_personas:` YAML key coerces to `[]`, not `None`) filters `get_all_tools(persona_name)`
  and is re-checked at dispatch in `stream_chat_with_tools()` — a call to a tool owned by a server
  the persona is excluded from is refused locally with an `Error:` result, never executed.
  **Mid-stream server failures**: some servers emit an in-band `{"error": {...}}` SSE data line
  (valid JSON, no `choices`, HTTP still 200); `_iter_completion_chunks()` logs it rather than
  raising `KeyError: 'choices'`, and a request that ends with no content, no tool calls and no
  `finish_reason` is re-sent **once** — never after anything was already streamed (that would
  duplicate tokens), never twice (no retry storms). A second abort raises `LLMStreamAborted`,
  which the chat router turns into a visible `error` SSE event and skips persistence. Tool rounds
  are local to the loop and are NOT persisted to chat history. See `docs/feature_mcp_support.md`.

- **LLM API key (remote LLMs)**: `app/services/llm_auth.py` resolves an optional API key once per
  process from the `TALKWITHME_LLM_API_KEY` env var (priority) or an `llm_api_key` file in the
  project root (`llm_api_key = <value>` format; `llm_api_key.example` is the committed template).
  The key is **deliberately not** part of `AppSettings` — `GET/PUT /api/settings` round-trip the
  settings models, so a model field would leak the key to disk and onto the API surface. It is
  never logged (the startup log reports only `configured`/`not configured`), and its value is
  never shown in the UI — the status endpoint (`GET /api/settings/llm-api-key`) answers
  `{configured, source}` only. It IS reloadable at runtime: `PUT`/`DELETE
  /api/settings/llm-api-key` store/clear the file key and call `invalidate_llm_api_key()`, so
  the next LLM request picks the change up — no restart. The env var keeps precedence over the
  file key. `llm.py` sends it as `Authorization:
  Bearer <key>` on every LLM call via its `_llm_client()` factory (both the streaming and the
  non-streaming router call build clients through it), and `llm.warn_if_plaintext_llm()` logs
  `Warning: your LLM connection uses http; your chats are sent in cleartext.` once per distinct
  URL — called from the lifespan and after every settings save (a save may (re)introduce an
  `http://` URL). - **Built-in tools**: `app/services/builtin.py` registers tools that run
  *locally* instead of over MCP (currently `add_memory`). They are offered on top of the MCP tools
  to tool-enabled personas, dispatched **before** any MCP lookup in `stream_chat_with_tools()`,
  and never touch the network. Built-in names are **reserved**: `load_tools()` skips (with a
  warning) any MCP server advertising one. Availability is per persona (`memory_size > 0`) and
  gated by `general.enable_persona_memories`. One behavioural quirk worth knowing: `add_memory`'s
  duplicate-memory no-op is deliberately **not** `Error:`-prefixed, because a failure chip invites
  small models to repeat the identical call every round until the iteration cap. See
  `docs/feature_persona_memory.md`. - **Settings update contract**: `PUT /api/settings` treats the
  `general:` section as a *partial update* — omitted fields (or an absent `general` section) keep
  their current values; only fields explicitly sent override. `GeneralSettingsRequest` in
  `app/models.py` uses `Optional` fields defaulting to `None`, and `update_settings` in
  `app/routers/settings.py` merges via `model_dump(exclude_none=True)`. Dialogs that don't edit
  general settings (the Servers dialog) must NOT send a `general` section, and the router must NOT
  rebuild `GeneralConfig` from request-body defaults — doing so is exactly how `show_tool_calls`
  got reset to `true` on every Servers-dialog save. If you add a new field to `GeneralConfig`, the
  merge preserves it automatically; no per-field wiring needed. The LLM/TTS/STT sections are full
  replacements, normalized on save: blank base URLs → `None` (which deactivates the feature via
  `is_active`). Changes take effect immediately — no restart. TTS engine parameters are a generic
  untyped map, `tts.parameters` (name → value; the hard-coded `num_steps`/`guidance_scale`/`seed`
  fields are gone — see `docs/feature_TTS_generification.md`): a legacy `tts:` block in
  settings.yaml is folded into `parameters` at **load** time (`TTSConfig` before-validator,
  `app/config.py`), so the old keys leave disk on the first save; "absent key = let the engine
  decide" replaced the seed 0→None convention. On save, `tts.parameters` is 422-validated against
  the cached TTS capabilities doc — **only** when that doc belongs to the exact `base_url` being
  saved (stale doc after an engine switch, negative cache, or empty cache → skip; the server's own
  422 is the backstop), and a successful save always calls `tts_client.invalidate_capabilities()`
  (slot clear only, no inline refetch — the save path is synchronous and offline-safe). -
  **Logging**: `app/main.py` configures logging via `logging.basicConfig(level=..., ...)` at
  import time (a no-op if the root logger already has handlers), because uvicorn's default config
  leaves the root logger at WARNING, which silently swallows every app `logger.info()` call (this
  is why per-server MCP discovery lines were invisible while failure `WARNING`s showed). The level
  defaults to INFO but is overridden for the run by `TALKWITHME_LOG_LEVEL` (a standard level name,
  case-insensitive; see `app/main.py::_resolve_root_log_level` and the README "Logging" section) —
  an invalid value warns and falls back to INFO. The `httpx` logger is separately pinned to
  WARNING because it logs one line per HTTP request. Note: `uvicorn --log-level` only affects
  uvicorn's own loggers, not the app's. - **Frontend**: Vanilla JS SPA, no bundler. Modules in
  `static/` communicate via shared globals in `state.js`. See the table below:

| File | Responsibility |
|------|---------------|
| `state.js` | Shared globals (personas, session state, chat room state, the `avatarSize` display preference + its `AVATAR_SIZES`/`DEFAULT_AVATAR_SIZE` name list (the frontend copy of `AVATAR_SIZES` in `app/config.py` — `tests/test_avatar_size.js` cross-checks it against the modal `<select>`, `tests/test_config.py` against `app/config.py`), TTS/STT flags incl. `ttsReferenceTextRequired` — the connected engine's transcript requirement, which is never stored on a persona, audio queue, message IDs) |
| `app.js` | Bootstrap, health checks, event listener setup, session management |
| `chat.js` | Message rendering, SSE stream handling (incl. `tool_call` chips), sending messages, persisted history rendering, audio playback buttons (sending a prompt and manual replays both clear the stop button's mute), the per-message action row (copy 📋 + delete 🗑 in one `.message-actions` wrapper) |
| `persistence.js` | History loading, audio upload helpers, audio URL generation |
| `persona.js` | Persona sidebar + editor modal (CRUD, incl. memory size field + "Clear saved memories") |
| `chatrooms.js` | Chat room dropdown, room filtering (`currentRoomPersonas()` — the single room-filter derivation), `refreshPersonaSidebar()` (side-effect-free repaint for engine-axis changes: never re-POSTs session personas), room editor (incl. echo chamber toggle), persona picker modal, room switching with history load |
| `settings.js` | Servers modal (LLM/TTS/STT config) |
| `tts-params.js` | Dynamic TTS parameter section of the Servers modal: pure core (capabilities doc → widget specs, rendered form → collected values, values → validation error) + DOM builders for the parameter rows and the engine info block |
| `gen-settings.js` | General settings modal (max persona replies, name mentions, context turns, tool-call visibility, persona memories toggle, chat-bubble avatar size) |
| `tts.js` | TTS synthesis, audio queues, Web Audio playback, audio persistence, speaking-bubble highlight, stop button (temporary "mute" over the queues — `stopAudioPlayback`/`stopAllAudioSources`/`updateStopButtonUI` + the `activeAudioSources` tracking in `playAudioSource`) |
| `stt.js` | Microphone recording, STT proxy, transcript insertion, audio persistence |
| `theme.js` | Theme toggle |
| `utils.js` | Shared helpers. Several are **single-owner** by design — see the guard list below the table |

### Single-owner helpers (`static/utils.js`)

These are the frontend's chokepoints. Each is the ONLY sanctioned way to do its
job; a second implementation elsewhere is exactly what the named guard test fails.

- **`applyAvatarSize()` / `normalizeAvatarSize()`** — the only writer of
  `body[data-avatar-size]` and the only place avatar-size names may be tested. A
  second whitelist, or a raw size comparison in another module, is what
  `tests/test_avatar_size.js` fails.
- **`comparePersonasByName()`** — the shared case-insensitive persona-name
  comparator (see **Persona list ordering**).
- **`personaVoiceBlock(persona, engineRequiresTranscript)`** — the only place a
  persona's files and the connected engine's transcript requirement may be joined,
  for the sidebar mute badge and its tooltip. **Display only, never a gate.**
- **`renderPersonaAvatar()`** — the shared avatar-bubble renderer: image when the
  persona has one, colored first initial only as a fallback. It may remove **only a
  child it added itself** (`replaceAvatarImageWithInitial()` snapshots the children
  that are not its own and hands them back), because the sidebar's 🔇 badge is a
  sibling in the same `.persona-avatar` bubble and a broken avatar must not delete
  the one element explaining why a persona is silent.
- **`generateMessageId()`** — the only place message IDs are made. Never call
  `crypto.randomUUID()` directly; it is undefined over plain HTTP by IP/hostname.
- **`copyTextToClipboard()`** — the only place the clipboard is touched, for the
  same reason (`navigator.clipboard` is undefined there too): it falls back to
  `execCommand` and resolves true/false instead of rejecting.
- **`installBackdropClose()`** — the only way a modal may close on a backdrop
  click. Never hand-roll an `overlay.addEventListener("click", ...)` handler whose
  test is `e.target === overlay` (see **Modal backdrop close**).
- **`isKnownMessageId(messageId)`** — the only place the frontend may ask whether a
  message ID is usable: an ID goes missing for a whole turn at a time, so a
  per-site truthiness test answers for every responder in it at once. Its equality
  counterpart is `belongsToMessage(item, messageId)` in `tts.js`, the only place two
  message IDs may be `===`. `tests/test_tts_resilience.js` fails any bare
  `if (messageId)`-style gate in any `static/*.js` and any raw comparison outside
  that helper.

**Persona list ordering**: Anywhere a list of personas is shown to the user (the sidebar, the
persona editor modal, the persona picker modal, and anything added in the future), it must be
sorted alphabetically and case-insensitively using `comparePersonasByName()` from `utils.js`. The
shared `personas` global is pre-sorted in `loadPersonas()` (`app.js`), but each render function
sorts its own input list rather than trusting the caller's order. **Do not** rely on `GET
/api/personas` returning any particular order — the backend intentionally returns personas in raw
directory/creation order; sorting is a display concern and belongs in the frontend only.

**Modal backdrop close**: every `.modal-overlay` may be closed by a backdrop click, and it must go
through `installBackdropClose(overlay, closeFn)` in `static/utils.js` — never a hand-written
`click` handler whose test is `e.target === overlay`. That obvious shape is broken by real browser
behaviour: **`click` is dispatched on the nearest common ancestor of the mousedown and mouseup
targets**, so pressing a checkbox/slider/file input inside a modal and releasing on the backdrop
closes the modal mid-drag with the half-filled form inside it. The helper therefore decides from
the **press pair** (mousedown *and* mouseup on the overlay itself, which also kills the mirror
case), and **both ends must be the main (left) button** — `mousedown`/`mouseup` fire once per
button, so a button-blind pair turns middle- or right-click on the backdrop into a close, and the
`mousedown` handler must *re-derive* the flag on every press so a non-main press disarms a stale
arming. Do not `preventDefault` the `contextmenu` to paper over it, and do not decide a close from
`click`/`auxclick`/`contextmenu`/pointer events instead. The covered modal set is **derived from
`templates/index.html`** at test time — never a hand-maintained list or count. Guard:
`tests/test_modal_backdrop.js`. See `docs/feature_modal_backdrop_close.md`.

**Message action row (copy + delete)**: every message row renders its per-message buttons through
**one** factory, `addMessageActionButtons(row, messageId, disabled)` in `static/chat.js`, called
from all four render paths (live user bubble, live assistant row, both persisted-history
renderers). Both buttons go into a single `.message-actions` wrapper appended as the **last**
child of the row's content container (`.user-message-content` for user rows, `.bubble-content` for
persona rows) — both containers are `flex-direction: column`, so bare sibling buttons stack
vertically instead of sitting side by side. Do not add a second per-button factory. The copy
button is never disabled (copying a partial reply is legal); only delete is. Anything that inserts
more content into those containers (the lazy `.message-audio` container in `getAudioContainer()`
today) must anchor `insertBefore()` on the `.message-actions` **wrapper**, never on a button
inside it: `insertBefore` requires a direct child, and the nested button throws `NotFoundError`
inside unawaited fetch chains whose `catch` logs "failed to persist audio" — i.e. replay buttons
that never appear. Clipboard access goes through `copyTextToClipboard()` in `utils.js`, never
`navigator.clipboard` directly (undefined over plain HTTP by IP/hostname). Guard:
`tests/test_copy_button.js`. See `docs/feature_copy_button.md`.

## Chat flow

`POST /api/chat` streams SSE. Every event is a single `data: <JSON>\n\n` line; the `type` field is
always present, and the frontend switches on it in `handleSSEEvent()` in `chat.js`. Event types:
`start`, `token`, `tool_call`, `done`, `error`, `complete`. The request body includes `chat_room`
(which room to persist to) and `message_id` (frontend-generated UUID for audio association).

**Persona pool.** `_resolve_room_personas()` in `app/routers/chat.py` is the authoritative source
of eligibility: the `"default"` room (or any room not present in `chatrooms.yaml`) includes all
personas; a named room is limited to its assigned personas, filtered to those that still exist. It
deliberately does NOT read the frontend-maintained `session.active_personas`.

**Persona selection modes:** `"router"` (LLM picks via a non-streaming `chat_completion()` at
`temperature=0.1`, `max_tokens=16`; the prompt includes each eligible persona's `router_hints`
plus the last `max_turns_for_context` turns of context; an unrecognized name or LLM failure falls
back to random), `"random"` (uniform over eligible personas), or an explicit persona name
(validated against the room; unknown values fall back to random).

**Multiple replies.** `general.max_persona_replies` (1–12, capped at the number of eligible
personas) controls how many personas answer one user message: multiple `start`/`token`/`done`
cycles, one per responding persona. The first responder comes from the selection mode; each
subsequent one is a random non-repeating pick from the remaining eligible personas. The sequence
is planned up front by the pure `_plan_responders()` in `app/routers/chat.py` (unit-tested
directly in `tests/test_chat_sse.py` — no SSE endpoint needed).

**Message IDs.** Both `start` and `done` carry `message_id` (server-generated UUID for that
persona's assistant message); `start` also carries `user_message_id` (the frontend's ID, echoed
back). `start` carries the assistant ID first **on purpose**: the frontend stamps it onto
streaming TTS items at enqueue time, so the ID must be generated *before* the `start` event is
emitted — moving it back after the stream reintroduces cross-turn audio misattribution.

**Echo chamber.** Each room has an `echo_chamber` flag (`PUT /api/chatrooms/{name}/echo-chamber`,
toggled by the left-panel checkbox — including `default`, which is synthesized and stores its flag
in `chatrooms.yaml`'s top-level `default_echo_chamber` key rather than in a room record). Read the
flag only through `room_echo_enabled()` in `app/config.py`, the single source of truth for the
default and named rooms. When enabled the LLM is bypassed entirely: each responding persona echoes
the user's message verbatim as a single `token` event, the count following
`general.max_persona_replies` (already capped at the room's eligible persona count) — first echo
from the persona the normal selection mode picked, each additional one a random non-repeating
pick. See `docs/feature_echo_chamber.md`.

**Tool calls.** `tool_call` is only emitted while a tool-enabled persona's agentic loop is
running, and only when `general.show_tool_calls` is true (the server suppresses the event, not the
frontend); payload: `{type, persona, tool_name, arguments, result, failed}`. `failed` is a
server-computed boolean (tool error, unknown tool, or unparseable/truncated arguments) — the
frontend styles the chip from it, not by sniffing the result string. Tool calls whose arguments
are not valid JSON (typically truncated at `max_tokens`) are never executed; the LLM receives an
`Error: ...` result and can retry. The agentic loop is capped at `mcp.max_tool_iterations` rounds
(default 8) per persona reply.

**Persona memories.** `memory_size` (0–16384 bytes, default 8192, `0` = disabled) lives in the
persona's `prompt.md` frontmatter; `memories.txt` holds one flattened line per memory. Two gates:
`general.enable_persona_memories` (default true) AND the persona's budget > 0. When both pass the
chat router appends the persona's memories to its system prompt before every LLM call, and the
built-in `add_memory` tool is offered to tool-enabled personas (its success/error strings reach
the LLM verbatim — it never sees exceptions). `memories.txt` is purged oldest-first whenever it
exceeds the budget: on save, best-effort on persona update when the budget is lowered, and on the
read path before injection (`persona_store.purge_memories_to_limit`, a cheap no-op when within
budget) — so a file inflated by an external editor is normalized before it reaches the LLM.
Contents are never cached (`read_memories()` re-reads per chat request). Editor contract:
`clear_memories=true` is sent **only** after an explicit click, and the update endpoint's
`memory_size` field is **required** (an omitted value must 422 rather than silently reset the
budget). See `docs/feature_persona_memory.md`.

**Global system prompt.** `general.global_system_prompt` (default empty) is appended to the
**end** of each persona's final system prompt — after any injected memories — by
`_with_global_system_prompt()` in `app/routers/chat.py`; whitespace-only counts as empty and
surrounding whitespace is stripped. It round-trips through the standard `general:` partial update:
omitted = keep, explicit `""` = clear. Users edit it in the General settings modal (README "Global
system prompt").

`general.persona_name_mentions` (default true) controls whether the frontend prefixes assistant bubbles with the persona's name. It is **frontend-only** — no backend or LLM effect.

**Avatar size.** `general.avatar_size` (default `"medium"`, closed set `AVATAR_SIZES` in
`app/config.py`) sizes the avatar next to each assistant bubble. Like `persona_name_mentions` it
is stored server-side (survives a browser change, no `localStorage`) but is **display-only**: no
LLM, TTS or persistence effect, and no chat-bubble rendering code reads it — `applyAvatarSize()`
in `static/utils.js` sets `body[data-avatar-size]` and `static/style.css` owns the pixels
(`--bubble-avatar-*` tokens, `medium` = the `:root` default), which is why the setting repaints
persisted history and live bubbles with no re-render. **Adding a size is four edits and zero JS**:
the name in `AVATAR_SIZES` in `app/config.py` *and* `static/state.js`, one `<option>` in the
modal, one `body[data-avatar-size="…"]` rule in `style.css` — and both suites cross-check all
four. Deliberate boundary: `PUT /api/settings` **422s** an unknown name (the `<select>` cannot
produce one) while a hand-edited `settings.yaml` typo warns once at startup and falls back to
`medium` (startup must never abort over a cosmetic preference). Only assistant rows are affected;
sidebar/picker/editor bubbles keep their fixed sizes. See `docs/feature_avatar_size.md`.

## Chat persistence

Every message is persisted to disk automatically — no configuration toggle needed.

- **Location**: `chatrooms/<room_name>/history.json` + audio files alongside it. - **Format**: JSON
  with `datetime` (ISO-8601) and `messages` array. Each message has `id` (UUID), `sender` ("USER"
  or persona name), `text`, and `audio` (array of filenames). **Audio files**: Named
  `<message_uuid>_<index>.<ext>` (e.g. `d4ee3044_1.wav`). Extension derived from MIME type, falls
  back to `.bin`. Audio that arrives *before* the message row exists (STT recordings upload before
  the chat request creates the user message; streaming TTS sentences upload while the reply is
  still streaming) is staged as `<message_uuid>_pending_<hex8>.<ext>` and automatically attached
  to the message's audio list when `persist_message()` runs — the staging registry lives in
  `app/persistence.py` (`_pending_audio`), in-memory only, so a process restart in that window
  leaves the (valid) file unreferenced. - **Room switching**: `GET
  /api/session/load-room/<room_name>` loads persisted history and populates the in-memory session.
  The name is validated against the room-name alphabet (422) before it touches disk — it also
  becomes the session's current room, which a later `POST /api/session/new` feeds to
  `clear_room()`. - **New Chat**: `POST /api/session/new` clears both in-memory history and
  deletes all files in the room's persistence directory. - **Room-name alphabet**: Room names are
  used verbatim as directory names under the persistence root, so the shared check
  `is_valid_room_name()` in `app/config.py` (`^[a-zA-Z0-9 _-]+$` — no dots, no slashes) gates
  every endpoint that accepts one: `POST /api/chat`'s `chat_room` body field (422 at the Pydantic
  model, before the handler, LLM, or persistence layer runs), `GET
  /api/session/load-room/<room_name>`, room creation, and the persistence router's `room` params.
  An unvalidated `../x` would `mkdir()` and write `history.json` outside the persistence root.
  Note that uvicorn percent-decodes the target *before* routing, so a `%2F`-encoded traversal
  arrives as one legal path segment. See `docs/feature_persistence_path_safety.md`. - **Audio
  upload**: `POST /api/persist/audio?room=<room>` accepts base64 audio and appends it to the
  message's audio list. `room` (room-name alphabet), `message_id` (no path separators) and
  `message_id` (not blank) are all 422-validated up front — all three flow into on-disk paths (a
  room dir is `mkdir`ed, the ID is interpolated into the filename). **The blank-ID 422 is not
  tidiness**: both filename writers interpolate the ID as a *prefix*, so `""` produces `_0.wav` /
  `_pending_<hex8>.wav`, which save successfully, report `"saved"`, and can never be served (the
  clip allowlist's base segment needs ≥1 character before the `_`) — a write-only recording.
  Nothing in the frontend can trigger it, so the 422 guards a hand-built request. See
  `docs/feature_persistence_path_safety.md`. - **Audio playback**: `GET
  /api/persist/audio/<room>/<filename>` serves persisted audio files. `room` passes the room-name
  alphabet (422); `filename` then passes `is_serveable_audio_filename()` (404), which is an
  **allowlist on the clip-name *shape*** the persistence writers produce (`<id>_<index>.<ext>` /
  `<id>_pending_<hex8>.<ext>`) — **never a denylist of room-internal file names**, because a
  `value != "history.json"` test still served the `history.tmp` a killed history write leaves
  behind. It carries **no container allowlist** (the extension comes from the client-advertised
  MIME type via `app/services/mime.py`), and it **imports** `mime.EXTENSION_SAFE_RE_CLASS` rather
  than re-typing it. Containment is re-checked after `resolve()` (a symlink in a room dir is a
  plain, well-shaped name). See `docs/feature_persistence_path_safety.md`. - **Single-message
  deletion**: `DELETE /api/persist/message/<room>/<message_id>` removes one message's row from
  `history.json` and deletes its audio (the row's `audio` list, its `_pending_audio` staging
  entries, and a best-effort sweep for remaining `<message_id>_`-prefixed files) under the same
  history lock that serializes uploads. When the room is the session's current room the in-memory
  `ChatMessage` goes too, so a deleted message stops reaching the LLM. 404 when the room has no
  message with that ID. See `docs/feature_persistence_path_safety.md` and
  `docs/feature_delete_message.md`.

The `SessionManager.add_user_message()` and `add_assistant_message()` methods take a `message_id` parameter and call `persistence.persist_message()` automatically.

## TTS and STT are independent

Each has its own `enabled` + `base_url` in `settings.yaml`. Use the `is_active` property (requires both enabled AND a non-empty base_url) instead of checking `enabled` alone.

**TTS server** (`app/routers/tts.py`, `app/services/tts_client.py`): the `/api/tts`,
`/api/tts/health` and `/api/tts/capabilities` routes are in the router; `synthesize()`,
`check_tts_health()` and `get_capabilities()` are in the client.

- **Two axes, never conflated**: the *persona* axis is files — `Persona.tts_capable`
  (`app/config.py`) is `bool(reference_audio)` and nothing else, because a persona directory
  outlives whichever engine is configured. The *engine* axis is the capabilities document —
  whether a transcript of the clip is mandatory is answered only where that document is in hand
  (never stored on a persona). A persona with a clip and no transcript must speak on an engine
  that does not need one; a persona a transcript-requiring engine cannot serve is refused locally,
  before any GPU work, with a **422** naming the persona, the engine and the fix. See
  `docs/feature_tts_transcript_requirement.md`. - **Status contract for `POST /api/tts`**: 404
  unknown persona, 400 persona with no reference clip, 503 unreadable clip, 503 TTS feature off
  (`SynthesisOutcome.INACTIVE`), 503 when the *cached* capabilities doc for the current base_url
  says `reference_audio: null` (the router check never fetches — streaming issues one
  `/synthesize` per sentence). Both engine-axis reads go through
  `_capabilities_for_current_engine()` (warm slot + matching base_url key, else `None` = "no
  evidence" = permissive). - `doc_requires_reference_text()` and `reference_text_refusal()` (in
  `app/services/tts_client.py`, beside `doc_supports_reference_audio()`) back **both** refusal
  sites: the router's warm-cache pre-check and `synthesize()` itself, which re-checks against the
  doc it just fetched and returns `SynthesisOutcome.LOCAL_REFUSAL` **before** the POST. A missing
  required field is a FastAPI *validation* 422, which `_is_content_refusal()` deliberately does
  not recognize — an un-preflighted request would pay invalidate+refetch+re-POST per sentence.
  `warn_missing_reference_text()` logs once per `(base_url, persona)`; `invalidate_capabilities()`
  clears that dedupe set (and the test fixture says so). - **Engine-axis facts reach the UI before
  they bite**: `GET /api/tts/health` reports `reference_text_required`, `GET /api/personas`
  reports `has_reference_audio` / `has_reference_transcript` as separate presence flags, and
  `personaVoiceBlock()` in `static/utils.js` is the ONLY place the two axes may be joined —
  **display only, never a gate** (a frontend pre-skip restores the original crime: silence with no
  explanation). `/api/tts/health` is the **one route allowed to FETCH** the capabilities doc (a
  settings save clears the slot, so a cache-only read would flicker the badge off exactly when the
  user swaps engines); the synthesis path may never fetch. `/health` and `/capabilities` run under
  `asyncio.gather` so a dead box costs one timeout, not two, and both self-guard on `is_active`
  (zero network when TTS is off). - **Frontend repaint rule**: `checkTTSHealth()` repaints the
  sidebar through `refreshPersonaSidebar()` in `static/chatrooms.js`, deliberately NOT
  `applyChatRoomFilter()` (which would also re-POST the room's active personas to
  `/api/session/personas` on what is only a repaint). Both derive the visible list from
  `currentRoomPersonas()`. - `GET /api/tts/capabilities` serves the engine's document **raw** (no
  wrapper — the frontend gates on `schema_version`); 503 when TTS is inactive or has no
  `/capabilities`. `?base_url=<url>` probes a specific (possibly unsaved) url: it bypasses the
  `is_active` gate, scheme-validates up front (422 for a scheme-less typo, so the field is fixable
  in place instead of hanging on a connect timeout), and fetches via `fetch_capabilities_url()` —
  a one-shot that never reads or writes the single-slot cache the synthesis path depends on. - The
  `/synthesize` payload is built from the cached doc: only advertised fields are sent; the four
  app-managed fields (`text`, `audio_base64`, `reference_text`, `language`) are never sourced from
  `settings.tts.parameters`; the persona's language code is sent only if the engine's `language`
  parameter accepts it (code-only contract — TalkWithMe never maps codes; a rejected code is
  omitted with a warning). With no doc available, synthesis falls back to the core vocabulary plus
  all configured `tts.parameters` unfiltered, with one warning per base_url.
  `settings.tts.streaming` is reported by `/api/tts/health` so the frontend picks its queueing
  strategy. - **A 422 from `/synthesize` is told apart by body, written the narrow way round**
  (`_is_content_refusal`): a JSON object with a **string** `detail` is a tts-serve *content*
  pre-flight and is returned as-is (refetching the doc cannot change it, and streaming issues one
  `/synthesize` per sentence, so a content refusal must never stampede the engine through a cache
  miss). Everything else — a FastAPI *validation* failure (`detail` is a **list**), a proxy's
  non-JSON error page, a non-tts-serve server's own envelope — means "this payload may have been
  built from a stale document" → invalidate, refetch, rebuild, retry **exactly once**. -
  `synthesize()` returns a `SynthesisResult` whose `outcome` (a `SynthesisOutcome`) is **the only
  thing the router classifies on**; `app/routers/tts.py::_FAILURE_HTTP_STATUS` is the single
  outcome→status mapping and it is **subscripted, never `.get(..., 502)`**. See
  `docs/feature_tts_voice_verdict.md` for the mapping, the enum-walk guards, and the
  `SynthesisResult.__post_init__` contradiction check.

**The refusal class**: every `POST /api/tts` failure body this router authors is `{"detail":
<sentence>, "refusal": <class or null>}`, built by the single `_failure_body()` helper. `detail`
is for the user's bubble; `refusal` (`REFUSAL_ENGINE` / `REFUSAL_PERSONA_FILES`) is the browser's
circuit-breaker class and the **only** thing the browser decides a voice on — the status cannot
carry that question, because `/api/tts` answers 422 both for those verdicts and for FastAPI
rejecting the request *body* (`TTSRequest.text` is `min_length=1`) before `tts_proxy()` runs at
all. `_voice_verdict_refusal()` derives the class from the **same** `ENGINE_REFUSAL_STATUSES`
table `_http_status_for_failure()` reads, so the number a caller sees and the class it acts on are
one decision read two ways. The key is present even when null, so a body **without** it is
provably not this app's answer. That invariant is enforced structurally:
`test_every_json_response_the_tts_proxy_returns_is_a_failure_body` fails on **any** `JSONResponse`
in `tts_proxy()` whose content isn't a `_failure_body(...)` call. Deliberately unlabelled: the
persona-with-no-clip 400, the inactive 503, and every 502. Client side: `isVoiceVerdict(err)` is
the one predicate, both playback queues call it, and anything the server did **not** class as a
refusal leaves every later sentence queued with no note. See `docs/feature_tts_voice_verdict.md`
and `docs/feature_tts_client_resilience.md`.

**STT server** (`app/routers/stt.py`, `app/services/stt_client.py`): `/api/stt` and
`/api/stt/health` in the router; `transcribe_audio()` and `check_stt_health()` in the client,
forwarding audio as multipart form data to an OpenAI-compatible `/v1/audio/transcriptions`
endpoint. `/api/stt` returns 503 when STT is not `is_active`. STT requires no per-persona config.

**STT flow**: the mic button (or **Ctrl+Space**) uses `getUserMedia` + `MediaRecorder`; click to
start, click again to stop. `requestMicrophoneStream()` in `static/stt.js` requests a mono track
(`channelCount: 1`) as a **soft** constraint, never `exact` — `exact` fails with
`OverconstrainedError` on devices that cannot produce mono, while multichannel USB interfaces get
recorded verbatim and the backend's downmix averages the voice under the VAD threshold. If the
constrained request fails for anything other than a cached permission denial (`NotAllowedError` is
rethrown), it retries once unconstrained. The blob is base64-POSTed to `/api/stt` with the actual
`MediaRecorder` MIME type (browsers differ), the transcript is **appended** to the input box
(never replaces), the recording is persisted via `persistence.js` with a playback button injected
into the live user bubble, and `sendMessage()` is called automatically. Any non-2xx (or a fetch
failure) disables the mic button for the rest of the session.

Both TTS and STT capture audio and persist it to the current room via `persistence.js`. TTS audio
is associated with the assistant message ID issued in the `start` event (stamped onto each TTS
item at enqueue time — never looked up in shared state at fetch-resolution time). STT audio is
associated with the user message ID generated before `sendMessage()`.

## Chat rooms

Chat rooms are stored in `chatrooms.yaml` and managed via `get_chatrooms()` / `save_chatrooms()` in `app/config.py`.

- The implicit **`"default"` room** always exists and always contains all configured personas. It
  cannot be created, persona-assigned, or deleted (the API rejects attempts with 400/409), and
  `GET /api/chatrooms/all` / `GET /api/chatrooms/default` synthesize it on the fly from the
  persona list. Its one modifiable property is the echo chamber flag, persisted in
  `chatrooms.yaml`'s top-level `default_echo_chamber` key (the room has no record there) — so
  **every** rebuild of the room list must go through `ChatRoomsConfig.with_rooms()`, which carries
  that flag over; constructing `ChatRoomsConfig(chat_rooms=...)` directly drops it. See
  `docs/feature_echo_chamber.md`. - Room names match case-insensitively and may only contain
  letters, numbers, spaces, hyphens, and underscores; creating a duplicate (or the reserved name
  `default`) is rejected with 409. - New rooms start with zero personas assigned; assigning a
  nonexistent persona returns 422. - Switching rooms loads persisted history from disk into the
  session rather than clearing it. - Deleting a room also deletes its persistence directory
  (`chatrooms/<name>/` — history + audio) via `persistence.delete_room()`: a re-created room with
  the same name starts with an empty history instead of resurrecting the deleted room's
  conversation. When the deleted room was the session's active room, the session is reset to
  `"default"` (its persisted history is loaded into memory) — otherwise it would keep pointing at
  a room that no longer exists, and the next message would recreate the deleted room's directory.

## API endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/personas` | List all personas (summary carries `tts_capable` plus the separate `has_reference_audio` / `has_reference_transcript` presence flags). Raw directory order — sorting is a frontend concern |
| `GET` | `/api/personas/{name}/detail` | Full persona detail |
| `POST` | `/api/personas` | Create a new persona (multipart form: text fields + optional avatar/reference audio files) |
| `PUT` | `/api/personas/{name}` | Update a persona (multipart form; a rename cascades to chat rooms and moves the directory unless unsafe) |
| `DELETE` | `/api/personas/{name}` | Delete a persona and its directory (cascades to chat rooms) |
| `POST` | `/api/personas/{name}/clone` | Clone a persona with a numeric suffix (`Name_2`, `Name_3`, …) |
| `GET` | `/api/personas/{name}/avatar` | Serve a persona's avatar image file |
| `GET` | `/api/personas/{name}/reference-audio` | Serve a persona's reference audio file (`ref.wav`) |
| `GET` | `/api/chatrooms` | List all chat rooms (excluding implicit "default") |
| `GET` | `/api/chatrooms/all` | List all chat rooms including "default" (feeds the frontend dropdown) |
| `GET` | `/api/chatrooms/{name}` | Get a single chat room (including "default") |
| `POST` | `/api/chatrooms` | Create a chat room (starts with no personas) |
| `DELETE` | `/api/chatrooms/{name}` | Delete a chat room (also deletes its persistence directory; resets the session to "default" when it was the active room) |
| `PUT` | `/api/chatrooms/{name}/personas` | Add personas to a room |
| `DELETE` | `/api/chatrooms/{name}/personas/{persona_name}` | Remove a persona from a room |
| `PUT` | `/api/chatrooms/{name}/echo-chamber` | Set/clear a room's echo chamber flag (works for `default` too — stored in `default_echo_chamber`) |
| `GET` | `/api/session` | Get current session state (history + active personas + current room) |
| `POST` | `/api/session/new` | Clear history and reset session (also clears persisted files) |
| `POST` | `/api/session/personas` | Update active personas for the session |
| `GET` | `/api/session/load-room/{room_name}` | Load persisted history for a room into the active session (422 for names outside the room-name alphabet) |
| `POST` | `/api/chat` | Send a message; returns an SSE stream (422 when `chat_room` is outside the room-name alphabet) |
| `POST` | `/api/persist/audio?room=<room>` | Upload base64 audio for a persisted message |
| `GET` | `/api/persist/audio/{room_name}/{filename}` | Serve a persisted audio file for playback |
| `DELETE` | `/api/persist/message/{room_name}/{message_id}` | Delete one persisted message and all of its audio (row, staged, and prefix-orphaned files) under the history lock; also drops the in-memory entry when the room is current. 404 when no such message |
| `GET` | `/api/persist/history/{room_name}` | Persisted message count for a room (`{room, message_count}`). Read-only — unlike `load-room` it does NOT switch the session. 422 for names outside the room-name alphabet |
| `GET` | `/api/tts/health` | TTS availability, `streaming`, and `reference_text_required` (an engine-axis fact, never persona data; this route may fetch the capabilities doc) |
| `POST` | `/api/tts` | Proxy text → TTS `/synthesize`; returns `{audio_base64, sample_rate}`. Every failure body is `{detail, refusal}` — `refusal` is the client's circuit-breaker class, `null` for a non-verdict, and a body without the key never came from this router |
| `GET` | `/api/tts/capabilities` | TTS capabilities document (raw, no wrapper); 503 when inactive or unreachable. Optional `?base_url=<url>` probes a specific (possibly unsaved) url: 422 on a scheme-less url, 503 when unreachable, never touches the cached doc |
| `GET` | `/api/stt/health` | STT availability status |
| `POST` | `/api/stt` | Proxy audio → STT `/v1/audio/transcriptions`; returns `{text, language}` |
| `GET` | `/api/settings` | Get current settings |
| `PUT` | `/api/settings` | Update and persist settings to `settings.yaml` |
| `GET` | `/api/settings/llm-api-key` | UI-managed LLM key status: `{configured, source}` (source is `"env"`, `"file"`, or `null` — never the value) |
| `PUT` | `/api/settings/llm-api-key` | Store a key in the project-root `llm_api_key` file (body `{"api_key": "***"}`; blank/newline-bearing/over-512 → 422). Takes effect on the next LLM request, no restart. Env var keeps precedence |
| `DELETE` | `/api/settings/llm-api-key` | Remove the stored file key (no-op when absent; cannot clear an env-var key) |

## Persona CRUD cascades

Renaming or deleting a persona cascades to `chatrooms.yaml` via `_cascade_persona_rename()` /
`_cascade_persona_delete()` in `app/routers/personas.py`. Keep this in sync if data models change.
Persona create/update/delete/clone are **multipart** (`POST`/`PUT` with `Form` text fields +
optional `UploadFile` avatar / reference audio); there is no JSON request model for them — the
`PersonaResponse`/`PersonaDetailResponse` in `app/models.py` are the only persona request/response
shapes, and they carry file *contents* and boolean capability flags rather than paths.
`memory_size` is a `Form` field on both create (default 8192) and update (**required** — no
server-side default, so an omitted value 422s instead of silently resetting the budget);
`clear_memories` is an optional boolean on update only; cloning carries the source's `memory_size`
over.

## Pydantic models

All request/response shapes and config models live in `app/models.py` and `app/config.py`. Add new fields there, not inline in routers.
