# MCP Server Support — Implementation Plan

## Problem

TalkWithMe personas have no ability to call external tools. We want to add MCP (Model Context
Protocol) server support so that personas can invoke tools from remote MCP servers during a chat
response, using a fully agentic loop in the backend.

## Approach

1. Add `allow_tool_calls: bool = False` to each `Persona` in `personas.yaml` / `app/config.py`.
2. Add an `mcp` section to `settings.yaml` with a list of named MCP server configs (SSE/HTTP transport only) and a `max_tool_iterations` cap (default 8).
3. On startup, query all configured MCP servers for their tool lists and cache them. Log warning on tool enumeration errors, and continue without those tools.
4. When a persona with `allow_tool_calls=True` responds, pass the cached tool list to the LLM.
5. Run an agentic loop: if the LLM returns a `tool_calls` response, invoke the tool on the appropriate MCP server, append the result, and re-query the LLM. Loop until a text response is produced or `max_tool_iterations` is reached.
6. Stream `tool_call` SSE events to the frontend for each tool invocation (with a new general setting `show_tool_calls: bool = True` to control visibility in the UI).

---

## Todos

### 1. Config: Persona `allow_tool_calls` field
- Add `allow_tool_calls: bool = False` to `Persona` in `app/config.py`.
- Add it to `PersonaCreateRequest`, `PersonaUpdateRequest`, `PersonaDetailResponse` in `app/models.py`.
- Update `save_personas()` to serialise it.
- Update the persona editor modal to expose this field as a checkbox.

### 2. Config: MCP section in `AppSettings`
- Add `MCPServerConfig(BaseModel)` with fields: `name`, `url`, `timeout: float = 10.0`.
- Add `MCPConfig(BaseModel)` with fields: `servers: List[MCPServerConfig]`, `max_tool_iterations: int = 8`.
- Add `mcp: MCPConfig = MCPConfig()` to `AppSettings`.
- Update `load_settings()` to parse the new section.
- Update `save_settings()` to serialise it.
- **Do not** expose `mcp` in the Settings UI (yaml-only for now).

### 3. Config: `show_tool_calls` in `GeneralConfig`
- Add `show_tool_calls: bool = True` to `GeneralConfig` in `app/config.py`.
- Add it to `GeneralSettingsRequest` and `GeneralSettingsResponse` in `app/models.py`.
- Add it to the General Settings modal in `static/gen-settings.js` (toggle checkbox).

### 4. MCP client service (`app/services/mcp_client.py`)
- Implement async HTTP client for MCP SSE/HTTP transport.
- `discover_tools(server: MCPServerConfig) -> List[dict]` — GET `/tools/list` (or MCP tool discovery endpoint), return OpenAI-format tool definitions.
- `call_tool(server: MCPServerConfig, tool_name: str, arguments: dict) -> str` — POST to the MCP tool call endpoint, return result as a string.
- Handle errors gracefully (log and return empty list / error string).

### 5. Tool registry (`app/services/tool_registry.py`)
- Module-level cache: `_tool_cache: dict[str, List[dict]]` (server name → tools) and `_server_map: dict[str, MCPServerConfig]` (tool name → server).
- `async load_tools() -> None` — query all configured MCP servers at startup, populate cache.
- `get_all_tools() -> List[dict]` — return the full merged tool list for the LLM.
- `get_server_for_tool(tool_name: str) -> Optional[MCPServerConfig]` — look up which server owns a tool.

### 6. Startup: initialise tool registry
- In `app/main.py` `lifespan`, after loading settings: call `await load_tools()`.
- Log the number of tools discovered and which servers responded.

### 7. Agentic tool-call loop in LLM service (`app/services/llm.py`)
- Add `stream_chat_with_tools(messages, tools) -> AsyncGenerator[event_dict, None]` — wraps the agentic loop.
  - Pass `tools` in the LLM payload if non-empty.
  - On a `tool_calls` finish reason: yield a `{"type": "tool_call", ...}` event, call `mcp_client.call_tool()`, append a `tool` role message, and loop.
  - On a `stop` finish reason: yield token events as usual.
  - Respect `max_tool_iterations` from settings.
  - Yields dicts (not SSE strings) so `chat.py` can format them uniformly.

### 8. Chat router: wire up tool calls (`app/routers/chat.py`)
- In `_chat_stream`, after resolving the persona, check `persona.allow_tool_calls`.
- If True, use `stream_chat_with_tools` with `get_all_tools()` instead of `stream_chat`.
- Handle the new `tool_call` event dict: emit a `tool_call` SSE event. If `show_tool_calls` is False, suppress the SSE emission but still process the loop.
- Accumulate only `token` type events into `full_text` for persistence.

### 9. Frontend: `tool_call` SSE event handling (`static/chat.js`)
- In `handleSSEEvent()`, add a `"tool_call"` case.
- Render a distinct inline indicator in the chat bubble (e.g. a small chip/badge showing the tool name) when `show_tool_calls` is enabled.
- The indicator is non-interactive (display only).

### 10. Persona editor modal: `allow_tool_calls` toggle (`static/persona.js`)
- Add a checkbox "Allow tool calls" to the persona editor modal.
- Populate from `PersonaDetailResponse`, submit in `PersonaUpdateRequest`.

---

## Key decisions

- **MCP transport**: SSE/HTTP only. No stdio support.
- **Agentic loop**: fully in the backend; frontend receives only `tool_call` events and final tokens.
- **Tool call visibility**: controlled by `general.show_tool_calls` (default `true`), added to the General Settings modal.
- **Max iterations**: `mcp.max_tool_iterations` (default 8) in settings.yaml.
- **Tool list scope**: all tools from all configured servers are merged into one flat list. The LLM chooses which tool to call; the registry maps the tool name back to the right server.
- **No Settings UI for MCP servers**: servers are configured in `settings.yaml` directly.

---

## Files to change

| File | Changes |
|------|---------|
| `app/config.py` | Add `MCPServerConfig`, `MCPConfig`, update `AppSettings`, `Persona`, `GeneralConfig`, load/save functions |
| `app/models.py` | Add `allow_tool_calls` to persona models; add `show_tool_calls` to general settings models |
| `app/services/mcp_client.py` | **New** — MCP SSE/HTTP discovery + invocation |
| `app/services/tool_registry.py` | **New** — startup tool caching, tool→server mapping |
| `app/services/llm.py` | Add `stream_chat_with_tools()` with agentic loop |
| `app/routers/chat.py` | Wire tool-call path; emit `tool_call` SSE events conditionally |
| `app/main.py` | Call `load_tools()` on startup |
| `static/chat.js` | Handle `tool_call` SSE event, render tool-call indicator |
| `static/gen-settings.js` | Add `show_tool_calls` checkbox to General Settings modal |
| `static/persona.js` | Add `allow_tool_calls` checkbox to persona editor modal |
| `settings.yaml` | Add new `mcp` section with an initially empty list of servers |
| `README.md` | Document new MCP feature (include example `settings.yaml` mcp entry) |
| `AGENTS.md` | Add or update information in this file as needed |

---

## Addendum: what actually shipped (access control, built-ins, mid-stream failures)

`app/services/mcp_client.py` speaks MCP (JSON-RPC 2.0 over the Streamable HTTP transport, protocol version 2025-03-26) with a *stateless, per-call* session — `initialize` runs on every discovery/call, no persistent sessions. `app/services/tool_registry.py` caches the discovered tools once at startup (called from `app/main.py` lifespan) and maps tool name → server; duplicate tool names across servers: first listed server wins. The cache is not refreshed by `reload_all()` — `mcp:` changes need a full restart. The `mcp:` section of `settings.yaml` is **yaml-only** (no UI, no API field) — `update_settings` in `app/routers/settings.py` copies it over from the current cache, otherwise a UI settings save would wipe it. **Per-persona access control (issue #138)**: `MCPServerConfig.allowed_personas` (empty = open to all, backward compatible; a bare `allowed_personas:` YAML key parses as `None` and is coerced to `[]` by a before-validator, so it means "open to all" rather than crashing startup) restricts which personas may use a server's tools. `tool_registry.get_all_tools(persona_name)` filters the cache per persona (the chat router passes the responding persona's name; the unfiltered form is still used for startup logging), and `stream_chat_with_tools()` re-checks `server.allows(persona.name)` at dispatch — a hallucinated call to a tool owned by a server the persona is excluded from is refused locally with an `Error:` result, never executed. The lifespan warns at startup when an allow-list names a persona that doesn't exist (a typo would otherwise silently starve the server). Personas with `allow_tool_calls` run `stream_chat_with_tools()` in `app/services/llm.py` (agentic loop; the final round is sent without `tools` to force a text answer). Tool rounds are local to the loop — they are NOT persisted to the chat history. **Mid-stream server failures**: some servers (observed: llama.cpp, when the model's output fails its tool-call parser grammar) emit an in-band `{"error": {...}}` SSE data line — valid JSON with no `choices`, HTTP still 200. `_iter_completion_chunks()` logs it as `LLM server error mid-stream: <error object>` (not a cryptic `KeyError: 'choices'`); a request that ends with no content, no tool calls, and no `finish_reason` (i.e. aborted) is re-sent **once** — in `stream_chat` and per-round in `stream_chat_with_tools` — never after anything was already streamed (that would duplicate tokens), and never more than once (no retry storms). If the retry aborts as well, `LLMStreamAborted` (in `app/services/llm.py`) is raised — the chat router turns it into a visible `error` SSE event and skips persistence, so a double abort can never surface as a silently persisted empty reply. MCP server URLs are validated at config load (must start with `http://` or `https://`) so a scheme-less typo fails loudly at startup instead of surfacing as per-request connection timeouts.

### Built-in tools

`app/services/builtin.py` registers tools that run *locally* instead of over MCP (currently `add_memory`, which appends to the persona's `memories.txt` under its `memory_size` budget; an exact duplicate — compared after the same normalization the file stores lines under — is a no-op success string, never a second line, and deliberately NOT `Error:`-prefixed, because a failure chip would invite the model to retry; small models such as Llama-3.2-1B repeat the identical call every round until the iteration cap). They are offered on top of the MCP tools to tool-enabled personas, are dispatched before any MCP lookup in `stream_chat_with_tools()`, and never touch the network. Built-in names are **reserved**: `load_tools()` silently skips (with a warning) any MCP server advertising a built-in name. Availability is per persona (`memory_size > 0`) and gated by `general.enable_persona_memories` — see **Persona memories** in Chat flow.

### Notes for future changes

- The tool cache is **not** refreshed by `reload_all()`: an `mcp:` section change needs a
  full app restart.
- `mcp:` is **yaml-only** (no UI, no API field). `update_settings` in
  `app/routers/settings.py` copies it over from the current cache — otherwise a UI settings
  save would wipe it.
- The lifespan **warns** at startup when an allow-list names a persona that does not exist
  (a typo would otherwise silently starve the server).
- MCP server URLs are validated at config load (must start with `http://` or `https://`) so
  a scheme-less typo fails loudly at startup instead of surfacing as per-request timeouts.
- Built-in names are **reserved**: `load_tools()` skips (with a warning) any MCP server
  advertising one.

Tests: `tests/test_mcp_client.py`, `tests/test_tool_registry.py`, `tests/test_builtin.py`,
and the tool-loop paths in `tests/test_llm.py`.
