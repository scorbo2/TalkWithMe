# Persistence path safety (issue #170)

Room names and message IDs are interpolated into **on-disk paths**, so every endpoint that
accepts one validates it before it touches disk. This file collects the four rules and the
bug classes they close.

## 1. The room-name alphabet

Room names are used verbatim as directory names under the persistence root, so the shared check `is_valid_room_name()` in `app/config.py` (`^[a-zA-Z0-9 _-]+$` — no dots, no slashes) gates every endpoint that accepts a room name: `POST /api/chat`'s `chat_room` body field (422 at the Pydantic model, before the handler, LLM, or persistence layer runs), `GET /api/session/load-room/<room_name>` (422), room creation, and the persistence router's `room` query/path params (422). An unvalidated `../x` would `mkdir()` and write `history.json` outside the persistence root — dots are the tell, and room names never need them.

## 2. Audio upload validation

`POST /api/persist/audio?room=<room>` accepts base64 audio and appends it to the message's audio list. `room` (422, room-name alphabet), `message_id` (422, no path separators) and `message_id` (422, not blank) are validated up front — all flow into on-disk paths (a room dir is `mkdir`ed, the ID is interpolated into the filename), so an unvalidated `../x` would escape the persistence root. The **blank-ID 422 is not tidiness**: both filename writers interpolate the ID as a *prefix*, so `""` produces `_0.wav` / `_pending_<hex8>.wav`, which save successfully, report `"saved"`, and can never be served (the clip allowlist's base segment needs ≥1 character before the `_`) — a write-only recording. Nothing in the frontend can trigger it (`generateMessageId()` always yields a UUID, and `static/tts.js` skips persisting entirely when the `start` event carried no ID), so the 422 guards a hand-built request only.

## 3. Clip names are an allowlist on name *shape*

`GET /api/persist/audio/<room>/<filename>` serves persisted audio files. `room` is validated against the room-name alphabet (422); otherwise a `..` segment (literal or `%2F`-encoded; uvicorn percent-decodes the target *before* routing, so it arrives as a legal single path segment) could read files outside the room's directory. `filename` then passes `is_serveable_audio_filename()` (404), which is an **allowlist on the clip-name shape** the persistence writers produce — `<id>_<index>.<ext>` / `<id>_pending_<hex8>.<ext>` — **never a denylist of room-internal file names**: `value != "history.json"` still served that file's crash residue, because `_write_history_file` uses `target.with_suffix(".tmp")`, which *replaces* `.json` → a hard kill mid-write leaves `history.tmp` holding the whole transcript (issue #170); the same rule also refuses `.DS_Store` and any future sidecar. The extension carries **no container allowlist** — `app/services/mime.py` derives it from the client-advertised MIME type and its output set is open by design, so a hand-maintained "known audio extensions" list would be a second copy of that knowledge, would stop nothing (the extension is client-influenced anyway via `POST /api/persist/audio`'s `mime_type`), and would silently mute replay for real-but-unlisted containers (`.m4a`, `.3gpp`). What it *does* accept is exactly `mime.EXTENSION_SAFE_RE_CLASS`, **imported** from `app/services/mime.py` rather than re-typed: the sanitizer filters a character *set* (`[a-z0-9_-]`) and has no "an extension starts alphanumeric" rule, so `_`/`-`-leading extensions are legal writer output. The first cut of this allowlist hand-copied that guess and the two drifted — an upload advertising `audio/_foo` was saved as `<id>_0._foo` and 404'd on every replay. Accepted boundary: a file named *exactly* like a clip is indistinguishable from one — the rule discriminates by name, not content. Containment is re-checked after `resolve()` because a symlink planted in a room dir is a perfectly plain, well-shaped filename.

## 4. Single-message deletion sweeps under the history lock

`DELETE /api/persist/message/<room>/<message_id>` removes one message's row from `history.json` and deletes all of its audio files (the row's `audio` list, its `_pending_audio` staging-registry entries, and a best-effort sweep for any remaining `<message_id>_`-prefixed file) — all under the same history lock that serializes uploads, so the `history.json` read-modify-write is atomic with respect to concurrent audio uploads (an upload that lands *after* the delete re-stages and leaves at most one orphaned staged file — the same residue class as the pre-existing crash orphans). When the room is the session's current room, the matching in-memory `ChatMessage` is removed too (the session stamps and tracks message IDs), so a deleted message stops reaching the LLM from the next turn. 404 when the room has no message with that ID (nothing deleted).

## Staged audio (the naming half)

**Audio files**: Named `<message_uuid>_<index>.<ext>` (e.g. `d4ee3044_1.wav`). Extension derived from MIME type, falls back to `.bin`. Audio that arrives *before* the message row exists (STT recordings upload before the chat request creates the user message; streaming TTS sentences upload while the reply is still streaming) is staged as `<message_uuid>_pending_<hex8>.<ext>` and automatically attached to the message's audio list when `persist_message()` runs — the staging registry lives in `app/persistence.py` (`_pending_audio`), in-memory only, so a process restart in that window leaves the (valid) file unreferenced.

## Gotchas

- **Percent-decoding happens before routing.** uvicorn percent-decodes the request target
  before it is split into path segments, so `%2e%2e%2f` arrives as a *legal single segment*.
  Alphabet checks must run on the decoded value — which is what `is_valid_room_name()` sees.
- **The extension is client-influenced** (`POST /api/persist/audio`'s `mime_type` →
  `app/services/mime.py`), so the clip allowlist validates *shape*, never container. See
  [helper_mime_to_extension.md](helper_mime_to_extension.md).
- **`history.tmp` is a real file.** `_write_history_file` uses
  `target.with_suffix(".tmp")`, which *replaces* `.json`; a hard kill mid-write leaves a
  sidecar holding the whole transcript. Any denylist of room-internal file names has to be
  rewritten every time a writer invents a sidecar (`.DS_Store`, lock files, backups);
  shape-allowlisting the clip names the writers produce is the rule that does not need
  maintaining.
- **`is_serveable_audio_filename()`'s extension class is imported** from
  `app/services/mime.py` (`EXTENSION_SAFE_RE_CLASS`), never re-typed. `tests/test_mime.py`
  asserts the identity.
- Accepted boundary: a file named *exactly* like a clip is indistinguishable from one. The
  rule discriminates by name, not content.

## Where it is locked in

`tests/test_persistence.py` (shape allowlist, both directions, staged-name half with the
random `hex8` pinned via `pin_staged_audio_hex()`), `tests/test_routers_persistence.py`
(the 422s), `tests/conftest.py::raw_asgi_get` (the traversal URLs httpx will not send) —
see [testing.md](testing.md).
