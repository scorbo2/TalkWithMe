# API key

This document describes an addition to the TalkWithMe app.
The goal is to allow the user to optionally configure an
API key for use when connecting to any OpenAI-compatible LLM.

## Current state

TalkWithMe was designed from day 1 to be a single-user application
for use on a secure local network. Security was deliberately never
given a high priority. The application currently expects to be able
to connect to any OpenAI-compatible LLM, without an API key.
The assumption was that the LLM would be hosted locally, though
this is technically not enforced - the user can enter any IP
or hostname for their LLM, even if it's outside the local network.

## Desired state

An API key can optionally be specified and used when connecting to
the LLM. There are several key considerations:

- the API key is NOT stored in `settings.yaml` (this file is tracked in git)
- on startup, the app will check for an env var `TALKWITHME_LLM_API_KEY` and
  a file in project root named `llm_api_key`. If both are set, the env var
  is used. If neither are set, no API key will be used.
- `llm_api_key` does NOT exist in git. User must create it. An example
  file called `llm_api_key.example` will be provided. User can rename
  this example file and fill in their key.
- `app/services/llm.py` adds `Authorization: Bearer <key>` to the httpx calls.
  The client currently builds a fresh `AsyncClient` per call - no shared headers,
  so each of the ~3 call sites will need it, or add a small shared-headers object.
- The API key is NEVER shown in the UI. Cannot be viewed/changed at runtime.
  **(Superseded 2026-12-26: keys are now manageable from the Servers settings
  dialog — see "UI-managed key" below. The value is still never shown, logged,
  or returned by any endpoint.)**
- The API key is NEVER logged.
- Add an explicit `.gitignore` entry for `llm_api_key` so that the file is
  not accidentally committed after the user creates it.

### Environment variable

`TALKWITHME_LLM_API_KEY` carries the raw API key as a string value.
If present, it is used verbatim. The env var takes priority over
the `llm_api_key` file.

### `llm_api_key`

An example file `llm_api_key.example` will be committed to git:

```
# If your LLM requires an API key to connect,
# rename this file to llm_api_key and fill
# in the value below.
#
# Alternatively, you can specify the key
# in the env var TALKWITHME_LLM_API_KEY
llm_api_key = your_key_here
```

### Documentation

The `README.md` for this project currently states "Fully local - no internet required,
no authentication". This should be amended:

```
- Fully local — no internet required, no authentication. You can connect to remote LLMs with an API key if you wish, but TalkWithMe can be run 100% locally. NOTE: only connect to remote LLMs that you trust.
```

Additionally, the "MCP tools" section of the README should contain one additional paragraph
warning about security concerns:

```
Be careful connecting MCP servers, especially if you are connecting to a remote LLM.
You are giving the LLM the ability to execute arbitrary tools, which might be a
privacy or security concern.
```

### Transport

TalkWithMe currently does not warn when using `http://` LLM URLs, because the assumption
was that it was being run on a trusted local network. The application should log a
warning when using `http://` and not `https://`: "Warning: your LLM connection uses http;
your chats are sent in cleartext."

## UI-managed key

**Status: implemented (Track B, 2026-12-26).** The original constraint —
"API key is NEVER shown in the UI, cannot be viewed/changed at runtime" —
is superseded: the key can now be managed from the LLM section of the
Servers settings dialog. Everything else in this document (file format,
env var name, precedence, gitignore, never-logged) stays in force.

### Precedence rule (A6)

1. `TALKWITHME_LLM_API_KEY` set to a non-blank value wins. The UI reports
   `source: "env"`; a file-stored key is ignored while the env var is set,
   and the env-var key cannot be cleared from the UI.
2. Otherwise the project-root `llm_api_key` file key is used
   (`source: "file"`) — replaceable and clearable from the UI.
3. Otherwise no key is sent (`configured: false`, `source: null`).

### API surface (A7)

A dedicated endpoint family on the settings router — the key never rides
the `PUT /api/settings` payload, and no response model carries it:

- `GET /api/settings/llm-api-key` → `{configured, source}` — status only,
  never the value.
- `PUT /api/settings/llm-api-key`, body `{"api_key": "***"}` → writes the
  `llm_api_key` file and invalidates the key cache, so the next outgoing
  LLM request uses it without a restart (A4). Blank or newline-bearing
  keys are rejected with 422. With the env var set, the file is still
  stored but the returned status says `source: "env"`.
- `DELETE /api/settings/llm-api-key` → removes the file (no-op when absent; an env-var
  key keeps precedence and the status keeps reporting `source: "env"`).

All three return the same status-only model.

### UI behaviour (A1/A2)

The LLM fieldset gains an **API Key** password input:

- Never pre-filled with a stored key. When a file key exists, a placeholder
  and a status line say so WITHOUT revealing the value.
- Save with a non-blank input stores the key (via `PUT`); a blank input
  leaves the stored key untouched. The key is sent only when the input is
  non-blank, and only through the dedicated endpoint.
- A **Clear stored key** button appears when a file key exists (`DELETE`);
  it is hidden when the key comes from the env var.
- With the env-var key active the status line reads "Configured via
  environment variable (TALKWITHME_LLM_API_KEY)" — visible, not manageable.
- Closing the dialog clears the input, so a typed key never lingers in the DOM.

### Storage and logging (A3/A5)

The key lives ONLY in the gitignored project-root `llm_api_key` file;
`settings.yaml` is byte-unchanged by key operations (test-enforced). The
value is never returned by any endpoint and never logged — logs name the
operation and the source (`env`/`file`), never the key.


