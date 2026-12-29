"""Configuration loading and validation.

Loads settings.yaml and the Personas directory from the project root.
Caches parsed config so we're not hitting disk on every request.

Personas are stored as per-persona subdirectories (see
app/services/persona_store.py). The legacy personas.yaml file is read
only for the one-time startup migration — never for anything else. The
tracked personas.yaml.example template is likewise read-only: it seeds
the two stock example personas when no Personas directory exists yet.
"""

import logging
import re
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

# All YAML file I/O goes through yaml_io (UTF-8 pinned + atomic writes) — see
# app/services/yaml_io.py for why a bare open() here broke Windows.
from app.services import yaml_io

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Persona memory limits (docs/feature_persona_memory.md)
# ---------------------------------------------------------------------------

DEFAULT_MEMORY_SIZE = 8192
"""Default per-persona memories.txt size budget, in UTF-8 bytes."""
MAX_MEMORY_SIZE = 16384
"""Hard cap for a persona's memory_size; larger values are invalid."""
MAX_MEMORY_LINE_CHARS = 1024
"""Max length of a single memory, in characters. Longer memories are
rejected, never truncated — the LLM can reformulate a shorter one."""


# ---------------------------------------------------------------------------
# General settings limits
# ---------------------------------------------------------------------------

MAX_PERSONA_REPLIES = 12
"""Hard cap for general.max_persona_replies. Referenced by GeneralConfig
here and by GeneralSettingsRequest in models.py, so a future cap change is
a one-line job (the old hard-coded 4 lived in both models plus the
frontend, and all four had to move in lockstep)."""

# Chat-bubble avatar size (docs/feature_avatar_size.md). The names are the
# whole contract: they are the API value, the `body[data-avatar-size=...]`
# selector in static/style.css, and the <select> options in the General
# settings modal. Deliberately symbolic (no pixel numbers here) — the pixels
# belong to the stylesheet, which is the only place that knows what a
# "large" avatar actually measures.
AVATAR_SIZE_SMALL = "small"
AVATAR_SIZE_MEDIUM = "medium"
AVATAR_SIZE_LARGE = "large"
AVATAR_SIZE_X_LARGE = "x-large"
AVATAR_SIZES = (
    AVATAR_SIZE_SMALL,
    AVATAR_SIZE_MEDIUM,
    AVATAR_SIZE_LARGE,
    AVATAR_SIZE_X_LARGE,
)
DEFAULT_AVATAR_SIZE = AVATAR_SIZE_MEDIUM
"""The size the UI shipped with before the option existed, so a settings.yaml
that never mentions `avatar_size` (i.e. every existing install) renders
exactly the bubbles it rendered yesterday."""

AvatarSize = Literal[
    AVATAR_SIZE_SMALL,
    AVATAR_SIZE_MEDIUM,
    AVATAR_SIZE_LARGE,
    AVATAR_SIZE_X_LARGE,
]
"""The allowed set as a type, so models.py never re-types the tuple."""


# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------

def clean_base_url(raw: Optional[str]) -> Optional[str]:
    """Normalize a user-supplied base URL (config models AND save-time
    comparisons must agree on the stored form — see the settings router).

    Strips surrounding whitespace and any trailing slashes, then maps an
    empty result to None. Trailing slashes matter because every client
    builds URLs as f"{base_url}/path": a stored trailing slash turns into
    a doubled "///path" that servers 404 on — and for TTS that 404 gets
    negative-cached, blinding /capabilities discovery for the process
    lifetime.
    """
    if raw is None:
        return None
    cleaned = raw.strip().rstrip("/")
    return cleaned or None


class LLMSettings(BaseModel):
    base_url: str = "http://localhost:8080"
    model: str = "default"
    max_tokens: int = 1024
    temperature: float = 0.8


# Pre-generification TTS parameter keys (docs/feature_TTS_generification.md,
# plan T2). A legacy settings.yaml stores them as top-level tts: fields; the
# before-validator below folds them into TTSConfig.parameters so an existing
# file keeps working with zero user action.
_TTS_LEGACY_PARAMETER_KEYS = ("num_steps", "guidance_scale", "seed")


class TTSConfig(BaseModel):
    enabled: bool = True
    base_url: Optional[str] = None
    timeout: float = 60.0
    streaming: bool = False
    # Stop-button integration (docs/feature_cancel_tts_on_stop.md): when
    # true, clicking the stop button CANCELS the current response's TTS
    # work — pending sentences are dropped, in-flight /api/tts fetches are
    # aborted, and the backend aborts the synthesis it was mid-way through.
    # False (the default) keeps the original mute-only stop design: audio
    # keeps being fetched and persisted, it just never plays.
    cancel_generation_on_stop: bool = False
    # Engine parameters, generically (TTS generification, plan T1): a name ->
    # value map for whatever the connected engine's /capabilities document
    # advertises. Deliberately UNtyped: values are validated at settings-save
    # time (routers/settings.py, against the cached capabilities doc) and by
    # the server's own 422s — a hand-edited YAML with a wrong value type must
    # never crash startup.
    parameters: Dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="before")
    @classmethod
    def _migrate_legacy_parameters(cls, data):
        """Fold legacy tts: keys (num_steps/guidance_scale/seed) into
        `parameters` (plan T2: migrate on load, not on save).

        Rules:
        - legacy keys only  -> folded into `parameters` (logged);
        - `parameters` AND legacy keys -> `parameters` wins, the legacy keys
          are warned about and dropped (never merged — a hand-edited mix is
          ambiguous by definition);
        - null values are dropped, because an absent key means "let the
          engine decide"; seed 0 is dropped the same way (the old UI's
          "0 = random" encoding is the predecessor of "absent = random").
        """
        if not isinstance(data, dict):
            return data
        # A non-dict `parameters` is a hand-editing accident (the field never
        # existed before this change, so no real file has one). Drop it with
        # a warning rather than letting pydantic crash startup.
        if "parameters" in data and not isinstance(data["parameters"], dict):
            logger.warning(
                "settings.yaml: tts.parameters must be a mapping of parameter "
                "name to value, got %r; ignoring it",
                type(data["parameters"]).__name__,
            )
            data = {**data, "parameters": {}}
        legacy_values = {k: data[k] for k in _TTS_LEGACY_PARAMETER_KEYS if k in data}
        if not legacy_values:
            return data
        cleaned = {k: v for k, v in data.items() if k not in _TTS_LEGACY_PARAMETER_KEYS}
        if "parameters" in cleaned:
            logger.warning(
                "settings.yaml: tts section has both 'parameters' and the "
                "legacy keys %s; keeping 'parameters' and ignoring the legacy "
                "keys",
                sorted(legacy_values),
            )
            return cleaned
        migrated = {
            key: value
            for key, value in legacy_values.items()
            if value is not None and not (key == "seed" and value == 0)
        }
        if migrated:
            logger.info(
                "settings.yaml: folded legacy TTS keys %s into tts.parameters "
                "(they leave the file on the next settings save)",
                sorted(migrated),
            )
        cleaned["parameters"] = migrated
        return cleaned

    @model_validator(mode="after")
    def _normalize_base_url(self) -> "TTSConfig":
        """Blank → None (implicitly disables TTS); trailing slashes stripped."""
        self.base_url = clean_base_url(self.base_url)
        return self

    @property
    def is_active(self) -> bool:
        """Feature is active only when explicitly enabled AND a base_url is configured."""
        return self.enabled and bool(self.base_url)


class STTConfig(BaseModel):
    """Speech-to-text configuration, independent of TTS."""
    enabled: bool = True
    base_url: Optional[str] = None
    timeout: float = 30.0

    @model_validator(mode="after")
    def _normalize_base_url(self) -> "STTConfig":
        """Blank → None (implicitly disables STT); trailing slashes stripped."""
        self.base_url = clean_base_url(self.base_url)
        return self

    @property
    def is_active(self) -> bool:
        """Feature is active only when explicitly enabled AND a base_url is configured."""
        return self.enabled and bool(self.base_url)


class GeneralConfig(BaseModel):
    """Application-wide feature flags and preferences."""
    persona_name_mentions: bool = True
    max_persona_replies: int = Field(default=1, ge=1, le=MAX_PERSONA_REPLIES)
    max_turns_for_context: int = Field(default=6, ge=1, le=50, description="Max history turns sent to the LLM")
    show_tool_calls: bool = True
    # Global kill-switch for the persona memory feature (docs/
    # feature_persona_memory.md). False disables the add_memory tool AND
    # stops injecting saved memories into system prompts — without touching
    # any persona's memory_size or deleting any memories.txt.
    enable_persona_memories: bool = True
    # Global instructions appended to the END of every persona's system
    # prompt in the chat flow (see _with_global_system_prompt in
    # routers/chat.py). This is the one place for rules that used to be
    # copy-pasted into every persona prompt (e.g. "no markdown — TTS can't
    # render it"). Empty/whitespace-only = feature off, nothing appended.
    global_system_prompt: str = ""
    # Where persona subdirectories live. Absolute, or relative to the
    # project root; None/empty falls back to <project root>/Personas.
    # yaml-only for now (no UI) — like the mcp: section, changes need a
    # restart, because the directory is resolved at startup and by the
    # persona router from this cache.
    personas_directory: Optional[str] = None
    # Display-only: how big the persona bubble avatar is in the chat panel
    # (docs/feature_avatar_size.md). Read by the frontend only — no LLM, TTS
    # or persistence effect. _coerce_hand_edited_yaml normalises anything
    # else to DEFAULT_AVATAR_SIZE, so this field can never hold garbage.
    avatar_size: AvatarSize = DEFAULT_AVATAR_SIZE

    @model_validator(mode="before")
    @classmethod
    def _coerce_hand_edited_yaml(cls, data):
        """Degrade hand-edited settings.yaml typos instead of crashing startup.

        enable_persona_memories is strict: anything that is not a real boolean
        in settings.yaml is invalid, logged, and replaced with the default
        (True). We intercept before pydantic's lax coercion, which would
        silently turn the string "false" into False — a far sneakier failure
        than a loud warning at startup.

        global_system_prompt is the inverse: a bare key ("global_system_prompt:")
        is perfectly valid YAML for "off", but parses as null — a plain str
        field rejects that and would take the whole app down at startup for
        what is just an empty value. Coerce null -> "" (same as omitting the
        key); no warning, because an intentionally-cleared field would log on
        every startup.

        avatar_size has no "empty means off" reading, so a bare key, a typo
        ("Avatar_Size", "big") or a non-string is a typo full stop: warn and
        fall back to the historical size. The Literal type alone would abort
        startup over a cosmetic display preference.
        """
        if not isinstance(data, dict):
            return data
        if "enable_persona_memories" in data:
            value = data["enable_persona_memories"]
            if not isinstance(value, bool):
                logger.warning(
                    "settings.yaml: invalid general.enable_persona_memories %r; "
                    "expected a boolean, assuming the default (true)",
                    value,
                )
                data = {**data, "enable_persona_memories": True}
        if "global_system_prompt" in data and data["global_system_prompt"] is None:
            data = {**data, "global_system_prompt": ""}
        if "avatar_size" in data and data["avatar_size"] not in AVATAR_SIZES:
            logger.warning(
                "settings.yaml: invalid general.avatar_size %r; expected one of "
                "%s, assuming the default (%s)",
                data["avatar_size"], ", ".join(AVATAR_SIZES), DEFAULT_AVATAR_SIZE,
            )
            data = {**data, "avatar_size": DEFAULT_AVATAR_SIZE}
        return data


class PlaybackConfig(BaseModel):
    """Transport-control settings for the play & playback feature
    (docs/spec-play-playback-comprehensive.md, R5/R6). Both default OFF,
    which keeps the pre-feature behaviour byte for byte: single-item
    replay clicks and the vanilla stop/pipeline.
    """
    # R5 — selecting a bubble's play control starts that bubble's FULL
    # playthrough sequence (all of its audio items, in order, from the
    # selection point) instead of a single item, cancelling whatever
    # sequence is currently playing or paused.
    restart_full_sequence: bool = False
    # R6 — selecting anywhere in the chat window stops whatever is
    # playing and restarts from the selected point (that bubble's audio,
    # from the selected item forward). Selection is scoped to the chat
    # window (room) it happens in.
    resume_from_selection: bool = False


class MCPServerConfig(BaseModel):
    """A single MCP server endpoint (SSE/HTTP transport only — no stdio)."""
    name: str
    url: str
    # gt=0: in httpx a 0.0 timeout does NOT mean "no timeout" — Timeout(0)
    # keeps a real zero and fails every request instantly, so the typo
    # would silently kill the server. le=300: a hung tool call should not
    # be allowed to stall the SSE stream for unreasonably long.
    timeout: float = Field(default=10.0, gt=0, le=300)
    # Per-persona access control (issue #138): personas allowed to use
    # this server's tools. Empty/missing = open to all tool-enabled
    # personas (the pre-#138 behaviour, so existing configs keep working).
    # Names are matched exactly, like every other persona identity in the app.
    allowed_personas: List[str] = Field(default_factory=list)

    def allows(self, persona_name: str) -> bool:
        """True when the persona may use this server's tools."""
        return not self.allowed_personas or persona_name in self.allowed_personas

    @field_validator("allowed_personas", mode="before")
    @classmethod
    def _bare_yaml_key_becomes_empty_list(cls, value):
        # A bare "allowed_personas:" key in settings.yaml (present, no
        # value) parses as None. The contract is "empty or missing =
        # open to all", and "missing" already defaults to [] — so None
        # must mean the same thing, or a user who wrote the key and
        # forgot the value gets a ValidationError crash at startup
        # instead of an open server.
        return [] if value is None else value

    @model_validator(mode="after")
    def _validate_url_scheme(self) -> "MCPServerConfig":
        # Fail at config load, not per-call: a scheme-less typo
        # ("localhost:9000") used to surface as a ConnectTimeout warning
        # buried in the log on every request instead of a clear startup error.
        if not self.url.startswith(("http://", "https://")):
            raise ValueError(
                f"MCP server '{self.name}': url must start with http:// or https://, got {self.url!r}"
            )
        return self


class MCPConfig(BaseModel):
    """MCP server configurations and the agentic tool-call loop cap."""
    servers: List[MCPServerConfig] = Field(default_factory=list)
    max_tool_iterations: int = Field(default=8, ge=1, le=50, description="Max tool-call rounds per persona reply")


class AppSettings(BaseModel):
    llm: LLMSettings = LLMSettings()
    tts: TTSConfig = TTSConfig()
    stt: STTConfig = STTConfig()
    general: GeneralConfig = GeneralConfig()
    playback: PlaybackConfig = Field(default_factory=PlaybackConfig)
    mcp: MCPConfig = Field(default_factory=MCPConfig)


# ---------------------------------------------------------------------------
# Personas
# ---------------------------------------------------------------------------

class Persona(BaseModel):
    name: str
    description: str = ""
    system_prompt: str
    router_hints: str = ""
    avatar_color: str = "#888888"
    avatar_image: Optional[str] = None
    reference_audio: Optional[str] = None
    reference_audio_transcript: Optional[str] = None
    reference_audio_language: str = "en"
    allow_tool_calls: bool = False
    # Size budget (UTF-8 bytes) for this persona's memories.txt. 0 disables
    # memory saving. The ge/le constraints are a safety net: persona_store
    # sanitizes frontmatter values before this model is constructed, and the
    # router validates form input, so out-of-range values should never reach
    # here (and a legacy prompt.md missing the key gets the default).
    memory_size: int = Field(default=DEFAULT_MEMORY_SIZE, ge=0, le=MAX_MEMORY_SIZE)
    # Where this persona's files live on disk (set by the directory scan;
    # None for personas assembled outside of it, e.g. in tests).
    persona_dir: Optional[Path] = None

    @property
    def tts_capable(self) -> bool:
        """Does this persona carry the voice material this app can work with?

        The reference CLIP is the only persona-side requirement. Whether a
        transcript of that clip is *also* mandatory is a property of the
        connected ENGINE, never of the persona: the tts-serve fleet splits
        three ways (four engines never accept a transcript and Whisper the
        clip themselves, most accept one optionally, three require one), and
        a persona directory outlives whichever engine happens to be configured
        in settings.yaml. Baking an engine verdict into persona data — or into
        the Persona form — would go stale on the next engine switch, and
        demanding a transcript the engine never wanted is exactly issue #164:
        permanent silence from a persona the engine would have voiced happily.

        The engine's own requirement is therefore enforced at the synthesis
        boundary, where its capabilities document is actually in hand — see
        `tts_client.doc_requires_reference_text()` /
        `tts_client.reference_text_refusal()`.
        """
        return bool(self.reference_audio)


class PersonasConfig(BaseModel):
    personas: List[Persona] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Chat Rooms
# ---------------------------------------------------------------------------

# Room names are used verbatim as directory names under the persistence root,
# so the alphabet doubles as a path-traversal guard: no dots, no slashes.
# Single source of truth — every endpoint that accepts a room name must run
# its value through is_valid_room_name() before it touches a path.
ROOM_NAME_PATTERN = re.compile(r"^[a-zA-Z0-9 _-]+$")


def is_valid_room_name(name: str) -> bool:
    """True when `name` is a legal chat-room name.

    The alphabet is letters, numbers, spaces, hyphens, and underscores.
    Because names become on-disk directory names, anything else (dots,
    slashes, ...) is rejected as a traversal attempt, not a typo.
    """
    return bool(ROOM_NAME_PATTERN.match(name))


class ChatRoom(BaseModel):
    """A named grouping of personas."""
    name: str
    persona_names: List[str] = Field(default_factory=list)
    echo_chamber: bool = False


class ChatRoomsConfig(BaseModel):
    """The persisted chat-room configuration (chatrooms.yaml)."""
    chat_rooms: List[ChatRoom] = Field(default_factory=list)
    # Echo-chamber flag for the implicit "default" room. That room is
    # synthesized on the fly (it always contains every persona) and never
    # gets a record in chat_rooms, so its flag has no per-room home — it
    # lives here, next to the rooms it governs. Absent in the YAML = False.
    default_echo_chamber: bool = False

    def with_rooms(self, rooms: List["ChatRoom"]) -> "ChatRoomsConfig":
        """A copy holding the given rooms, with the default-room flag intact.

        Every mutation endpoint rebuilds this config from a new room list.
        Routing all of them through this helper is what keeps
        default_echo_chamber from being silently dropped on every room
        create/delete/assignment (a config-rebuild footgun this project
        has already tripped over once, with general settings).
        """
        return ChatRoomsConfig(
            chat_rooms=list(rooms),
            default_echo_chamber=self.default_echo_chamber,
        )


def room_echo_enabled(config: ChatRoomsConfig, room_name: str) -> bool:
    """True when the named room has its echo chamber enabled.

    Single source of truth for the flag, so the chat flow and the API
    cannot drift apart. Case-insensitive. The implicit "default" room is
    read from the config-level flag; a name not in the config is simply
    off (the chat flow may receive any name from the request).
    """
    if room_name.lower() == "default":
        return config.default_echo_chamber
    room = next(
        (r for r in config.chat_rooms if r.name.lower() == room_name.lower()),
        None,
    )
    return room.echo_chamber if room else False


# ---------------------------------------------------------------------------
# Loading helpers
# ---------------------------------------------------------------------------

_PROJECT_ROOT = Path(__file__).resolve().parent.parent
_settings_cache: Optional[AppSettings] = None
_personas_cache: Optional[PersonasConfig] = None
_chatrooms_cache: Optional[ChatRoomsConfig] = None


def load_settings(path: Optional[Path] = None) -> AppSettings:
    """Parse settings.yaml. Falls back to defaults if file is missing."""
    global _settings_cache
    target = path or _PROJECT_ROOT / "settings.yaml"
    if not target.exists():
        return AppSettings()
    raw = yaml_io.load_yaml_file(target) or {}
    _settings_cache = AppSettings(
        llm=LLMSettings(**raw.get("llm", {})),
        tts=TTSConfig(**raw.get("tts", {})),
        stt=STTConfig(**raw.get("stt", {})),
        general=GeneralConfig(**raw.get("general", {})),
        playback=PlaybackConfig(**raw.get("playback", {})),
        mcp=MCPConfig(**raw.get("mcp", {})),
    )
    return _settings_cache


def get_personas_directory() -> Path:
    """Resolve the configured Personas directory.

    ``general.personas_directory`` may be absolute or relative to the
    project root; missing/empty falls back to <project root>/Personas.
    """
    configured = (get_settings().general.personas_directory or "").strip()
    if not configured:
        return _PROJECT_ROOT / "Personas"
    path = Path(configured).expanduser()
    return path if path.is_absolute() else _PROJECT_ROOT / path


def load_personas() -> PersonasConfig:
    """Load personas from the configured Personas directory and cache them.

    Startup decision matrix (docs/feature_persona_autodiscovery.md):

    * ``personas.yaml`` AND a populated Personas directory -> warn
      loudly; the directory wins and the YAML is left in place (it is
      IGNORED — not renamed, not deleted).
    * ``personas.yaml`` only -> one-time automatic migration into the
      directory (an existing-but-empty directory counts as "only the
      YAML" — it is user data being filled); the YAML is renamed to
      personas.yaml.bak on success. Checked before the example so user
      data always beats the template.
    * No ``personas.yaml``, no Personas directory, and the tracked
      ``personas.yaml.example`` present -> the stock example personas are
      seeded from it. The example is consumed READ-ONLY: it is never
      renamed, modified, or deleted (no .bak), and it is silently
      ignored whenever the directory exists — even an existing-but-empty
      one, so deleting every persona does not resurrect the examples on
      the next restart.
    * No ``personas.yaml`` and no Personas directory at all (the example
      was deleted) -> log "No personas found!", create the (empty)
      directory, and start with zero personas.

    Raises on fatal errors (uncreatable directory, failed migration):
    the app must not run while unsure where its personas live.
    """
    global _personas_cache
    # Imported lazily: persona_store imports the Persona models from this
    # module, so a top-level import would be circular.
    from app.services import persona_store

    root = get_personas_directory()
    legacy_yaml = _PROJECT_ROOT / "personas.yaml"
    example_yaml = _PROJECT_ROOT / "personas.yaml.example"

    if legacy_yaml.is_file():
        if _personas_directory_populated(root):
            logger.warning(
                "Both personas.yaml and the Personas directory (%s) exist. "
                "The directory takes precedence and personas.yaml is IGNORED. "
                "Delete or rename personas.yaml to silence this warning.",
                root,
            )
        else:
            persona_store.migrate_from_legacy_yaml(legacy_yaml, root)
    elif not root.is_dir():
        # Note the stricter gate than the legacy branch above: the example
        # only seeds when the directory is missing entirely, never into an
        # existing-but-empty one (resurrection guard).
        if example_yaml.is_file():
            logger.info(
                "No Personas directory; seeding example personas from %s",
                example_yaml.name,
            )
            persona_store.migrate_from_legacy_yaml(example_yaml, root, backup=False)
        else:
            logger.error("No personas found!")
            logger.error("Persona directory: %s", root)
            try:
                root.mkdir(parents=True)
            except OSError as exc:
                logger.error("Cannot create the Personas directory %s: %s — aborting startup.", root, exc)
                raise persona_store.PersonaStorageError(
                    f"cannot create personas directory {root}: {exc}"
                ) from exc
            logger.info("Created empty Personas directory: %s", root)

    _personas_cache = PersonasConfig(personas=persona_store.scan_personas_directory(root))
    return _personas_cache


def _personas_directory_populated(root: Path) -> bool:
    """True when the directory exists and holds at least one persona subdirectory."""
    if not root.is_dir():
        return False
    return any(entry.is_dir() for entry in root.iterdir())


def set_personas_cache(config: PersonasConfig) -> None:
    """Replace the in-memory persona cache without touching the disk.

    The persona router calls this after every directory mutation; the
    directory on disk is the source of truth, so there is nothing to
    persist here. Skipping this step is how the UI ends up stale until
    the next restart — it has happened before.
    """
    global _personas_cache
    _personas_cache = config


def get_settings() -> AppSettings:
    """Return cached settings, loading if necessary."""
    if _settings_cache is None:
        return load_settings()
    return _settings_cache


def get_personas() -> PersonasConfig:
    """Return cached personas, loading if necessary."""
    if _personas_cache is None:
        return load_personas()
    return _personas_cache


def save_settings(config: AppSettings, path: Optional[Path] = None) -> None:
    """Serialize AppSettings back to settings.yaml and update the in-memory cache."""
    global _settings_cache
    target = path or _PROJECT_ROOT / "settings.yaml"
    raw = {
        "llm": config.llm.model_dump(exclude_none=False),
        "tts": config.tts.model_dump(exclude_none=False),
        "stt": config.stt.model_dump(exclude_none=False),
        "general": config.general.model_dump(exclude_none=False),
        "playback": config.playback.model_dump(exclude_none=False),
        "mcp": config.mcp.model_dump(exclude_none=False),
    }
    yaml_io.save_yaml_file(target, raw)
    _settings_cache = config


def get_chatrooms() -> ChatRoomsConfig:
    """Return cached chat rooms, loading if necessary."""
    if _chatrooms_cache is None:
        return load_chatrooms()
    return _chatrooms_cache


def load_chatrooms(path: Optional[Path] = None) -> ChatRoomsConfig:
    """Parse chatrooms.yaml. Returns empty config if file is missing."""
    global _chatrooms_cache
    target = path or _PROJECT_ROOT / "chatrooms.yaml"
    if not target.exists():
        return ChatRoomsConfig()
    raw = yaml_io.load_yaml_file(target) or {}
    _chatrooms_cache = ChatRoomsConfig(
        chat_rooms=[ChatRoom(**cr) for cr in raw.get("chat_rooms", [])],
        # A bare key ("default_echo_chamber:") is YAML null — treat it as
        # off rather than crashing, same convention as global_system_prompt.
        default_echo_chamber=raw.get("default_echo_chamber") or False,
    )
    return _chatrooms_cache


def save_chatrooms(config: ChatRoomsConfig, path: Optional[Path] = None) -> None:
    """Serialize ChatRoomsConfig back to chatrooms.yaml and update the in-memory cache."""
    global _chatrooms_cache
    target = path or _PROJECT_ROOT / "chatrooms.yaml"
    raw = {
        "chat_rooms": [
            cr.model_dump(exclude_none=False)
            for cr in config.chat_rooms
        ],
        # Written unconditionally (even when false) so the file is an
        # explicit statement of state, matching how save_settings()
        # serializes every field.
        "default_echo_chamber": config.default_echo_chamber,
    }
    yaml_io.save_yaml_file(target, raw)
    _chatrooms_cache = config


def reload_all():
    """Force-reload all config files. Useful for dev hot-reload."""
    global _settings_cache, _personas_cache, _chatrooms_cache
    _settings_cache = None
    _personas_cache = None
    _chatrooms_cache = None
    load_settings()
    load_personas()
    load_chatrooms()
