# The MIME → extension helper (`app/services/mime.py`)

`app/services/mime.py::mime_to_extension()` is the single, deterministic implementation of MIME type → file extension, shared by `app/persistence.py` (dotted on-disk audio filenames, via its `_audio_file_extension` wrapper) and `app/services/stt_client.py` (the STT multipart part name). It never consults `mimetypes.guess_extension()`: that function answers from the host OS's mime database, which differs per platform (macOS maps `audio/webm` → `.weba`, most Linux boxes → nothing), which is exactly how the STT filename — and two tests that pinned it — became platform-dependent. Rules: strip `;params`, take the subtype after the *last* `/` (so malformed multi-slash input can never leak a path separator into a filename), drop a `+suffix` structured-syntax tail, drop a vendor `x-` prefix, alias `mpeg` → `mp3`, else fall back to `bin`. If you need a file extension from a MIME type, use this — do not reintroduce a `mimetypes` lookup (the poison-guard tests in `tests/test_mime.py` and `tests/test_tts_stt_clients.py` fail loudly on every platform if you do).

## Why it exists as its own module

Two callers need the same answer and must never disagree:

| Caller | Uses it for | Fallback it sees |
|---|---|---|
| `app/persistence.py` (via `_audio_file_extension`) | the dotted extension of an on-disk clip name (`<id>_1.wav`) | `.bin` |
| `app/services/stt_client.py` | the multipart part name sent to the STT server | `bin` |

The dot belongs to the caller, not the helper. `tests/test_mime.py` pins the rule
table (the "unit" level); the per-caller formatting and end-to-end filename
assertions live with the integrations in `tests/test_persistence.py` and
`tests/test_tts_stt_clients.py`.

## The exported safety alphabet

`EXTENSION_SAFE_CHARS` / `EXTENSION_SAFE_RE_CLASS` are exported from this module
because `app/persistence.py`'s clip-name allowlist (see
[feature_persistence_path_safety.md](feature_persistence_path_safety.md)) **imports**
them rather than re-typing them. The sanitizer, the character set, and the regex
class are one fact in three clothes: they must not drift. Note that the sanitizer
deliberately has **no** "an extension must start alphanumeric" rule, so `_`/`-`
leading extensions are legal writer output — the first cut of the allowlist
hand-copied that guess, the two copies drifted, and an upload advertising
`audio/_foo` was saved as `<id>_0._foo` and then 404'd on every replay.

## Gotchas

- `mimetypes.guess_extension()` is the poison. Do not reintroduce it: the OS mime
  database differs per platform (macOS maps `audio/webm` → `.weba`, most Linux
  boxes map it to nothing), and that platform dependence is exactly how the STT
  part name — and two tests that pinned it — became machine-dependent. The
  poison-guard tests in `tests/test_mime.py` and `tests/test_tts_stt_clients.py`
  fail loudly on every platform if you do.
- A hand-maintained "known audio extensions" list is *not* a substitute for the
  allowlist in the persistence router: the extension set is open by design, and
  an extension would be a second copy of knowledge that stops nothing (it is
  client-influenced via `POST /api/persist/audio`'s `mime_type`) while silently
  muting replay for real-but-unlisted containers (`.m4a`, `.3gpp`).
