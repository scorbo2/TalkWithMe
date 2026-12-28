"""Pydantic request / response models for the TalkWithMe API."""

from typing import Any, Dict, List, Optional, Literal

from pydantic import BaseModel, Field, field_validator

from app.config import (
    AvatarSize,
    DEFAULT_MEMORY_SIZE,
    MAX_MEMORY_SIZE,
    MAX_PERSONA_REPLIES,
    is_valid_room_name,
)


# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------

class ChatRequest(BaseModel):
    """User sends a message; optionally picks who answers."""
    message: str = Field(..., min_length=1, description="The user's message text")
    who_answers: str = Field(
        default="router",
        description='One of "router", "random", or a persona name',
    )
    chat_room: str = Field(
        default="default",
        description="The chat room this message belongs to (for persistence)",
    )
    message_id: Optional[str] = Field(
        default=None,
        description="Frontend-generated UUID for this message (for audio association)",
    )

    @field_validator("chat_room")
    @classmethod
    def _validate_chat_room(cls, value: str) -> str:
        # chat_room flows straight into on-disk paths (history.json + audio
        # files are created under the persistence root). Anything outside the
        # room-name alphabet is a traversal attempt, not a typo.
        if not is_valid_room_name(value):
            raise ValueError(
                "Room name may only contain letters, numbers, spaces, hyphens, and underscores."
            )
        return value


class SessionPersonasRequest(BaseModel):
    """Update which personas are active in the current session."""
    active_personas: List[str] = Field(
        ..., min_length=1, description="List of persona names to activate"
    )


# Persona create/update requests have no pydantic models on purpose: they
# are multipart/form-data (text fields + optional file uploads), so the
# shape is declared with FastAPI Form/File parameters on the router
# instead (see app/routers/personas.py).


class TTSRequest(BaseModel):
    """Proxy request to the TTS server."""
    text: str = Field(..., min_length=1, description="Text to synthesize")
    persona_name: str = Field(..., description="Which persona to synthesize for")


class STTRequest(BaseModel):
    """Proxy request to the STT server."""
    audio_base64: str = Field(..., min_length=1, description="Base64-encoded audio to transcribe")
    audio_mime_type: Optional[str] = Field(
        default="audio/webm",
        description="MIME type of the recorded audio (e.g. audio/webm, audio/ogg)",
    )


# ---------------------------------------------------------------------------
# Response models
# ---------------------------------------------------------------------------

class PersonaResponse(BaseModel):
    """A single persona definition returned to the frontend."""
    name: str
    description: str
    avatar_color: str
    # Presence flag, not a path: the browser can't open filesystem paths,
    # and the file is owned by the persona directory (served via
    # GET /api/personas/{name}/avatar).
    avatar_image: bool = False
    tts_capable: bool = False
    # Two separate presence flags so the UI can tell "this persona has no voice"
    # apart from "this persona's voice is unusable on the engine currently
    # connected" (issue #164, phase 2). tts_capable stays the chat-path gate —
    # the persona axis alone — while these two exist for display, which is the
    # only place the persona and engine axes may be combined. Presence only:
    # paths never leave the server.
    has_reference_audio: bool = False
    has_reference_transcript: bool = False


class PersonaDetailResponse(BaseModel):
    """Full persona detail including all editable fields.

    File-backed fields are reported as presence/contents, not paths:
    the avatar is a bool (file served via /avatar), the reference audio
    is a bool (file served via /reference-audio), and the transcript is
    the actual file contents (null if the file is absent).
    """
    name: str
    description: str
    system_prompt: str
    router_hints: str
    avatar_color: str
    avatar_image: bool = False
    reference_audio: bool = False
    reference_audio_transcript: Optional[str] = None
    reference_audio_language: str
    allow_tool_calls: bool = False
    memory_size: int = Field(
        default=DEFAULT_MEMORY_SIZE,
        ge=0,
        le=MAX_MEMORY_SIZE,
        description="Size budget (bytes) for the persona's memories.txt; 0 disables memory saving",
    )
    tts_capable: bool = False


class SessionState(BaseModel):
    """Current session snapshot for the frontend."""
    history: List[dict] = Field(default_factory=list)
    active_personas: List[str] = Field(default_factory=list)
    current_room: str = Field(default="default", description="The currently active chat room")


class PersistedMessage(BaseModel):
    """A persisted chat message loaded from disk."""
    id: str
    sender: str
    text: str
    audio: List[str] = Field(default_factory=list)


class PersistedHistoryResponse(BaseModel):
    """Persisted chat history for a room."""
    room: str
    datetime: Optional[str] = None
    messages: List[PersistedMessage] = Field(default_factory=list)


class AudioUploadRequest(BaseModel):
    """Frontend uploads audio for a persisted message."""
    message_id: str
    audio_base64: str
    mime_type: Optional[str] = None


class STTResponse(BaseModel):
    """Transcribed text from an OpenAI-compatible STT server."""
    text: str
    language: str = "en"
    language_probability: Optional[float] = None


class TTSHealthResponse(BaseModel):
    """TTS availability status."""
    enabled: bool
    available: bool = Field(
        default=False,
        description="True if the TTS server responded to /health",
    )
    streaming: bool = Field(
        default=False,
        description="True if streaming (sentence-by-sentence) TTS mode is configured",
    )
    server_type: Optional[str] = Field(
        default=None,
        description="Server type reported by the TTS server's /health endpoint (e.g. dots.tts)",
    )
    reference_text_required: bool = Field(
        default=False,
        description=(
            "True when the CONNECTED ENGINE's capabilities document proves it "
            "demands a transcript of the persona's reference clip. An "
            "engine-axis fact, reported here (never on the persona) because a "
            "persona outlives whichever engine is configured. False also means "
            "'not known' — no capabilities document reachable, or TTS inactive. "
            "This route deliberately fetches (and warms the cache) so the value "
            "is not stale right after a settings save cleared the slot; the "
            "synthesis path, which runs once per sentence, still never fetches."
        ),
    )


class STTHealthResponse(BaseModel):
    """STT availability status."""
    enabled: bool
    available: bool = Field(
        default=False,
        description="True if the STT server responded to /health",
    )


# ---------------------------------------------------------------------------
# Settings models
# ---------------------------------------------------------------------------

class LLMSettingsRequest(BaseModel):
    """LLM configuration from the settings editor."""
    base_url: str = Field(..., min_length=1)
    model: str = Field(..., min_length=1)
    max_tokens: int = Field(..., ge=1)
    temperature: float = Field(..., ge=0.0, le=1.0)


class TTSSettingsRequest(BaseModel):
    """TTS configuration from the settings editor.

    `parameters` is the generic engine parameter map (TTS generification,
    plan T1): name -> value for whatever the connected engine's
    /capabilities document advertises. "No value" is an absent key — the
    old seed 0->None convention is gone. Legacy num_steps/guidance_scale/
    seed keys from a pre-generification client are ignored on purpose:
    they degrade to engine defaults instead of erroring, until the dynamic
    parameter form replaces the static fields (plan M4).
    """
    enabled: bool = True
    base_url: str = Field(default="", min_length=0)
    timeout: float = Field(..., ge=5, le=300)
    streaming: bool = False
    # Stop-button integration (docs/feature_cancel_tts_on_stop.md). Default
    # False so a client that never heard of the field (an older frontend, a
    # hand-built PUT) keeps the mute-only stop behaviour instead of silently
    # opting into cancellation.
    cancel_generation_on_stop: bool = False
    parameters: Dict[str, Any] = Field(default_factory=dict)


class STTSettingsRequest(BaseModel):
    """STT configuration from the settings editor."""
    enabled: bool = True
    base_url: str = Field(default="", min_length=0)
    timeout: float = Field(..., ge=5, le=300)


class GeneralSettingsRequest(BaseModel):
    """General configuration from the settings editor.

    A partial update: all fields are optional, and omitted fields (None)
    keep their current values (see update_settings in routers/settings.py).
    With required-with-default fields, any client that didn't manage a
    field silently reset it to its default — e.g. the Servers dialog used
    to wipe out show_tool_calls on every save.
    """
    persona_name_mentions: Optional[bool] = None
    max_persona_replies: Optional[int] = Field(default=None, ge=1, le=MAX_PERSONA_REPLIES)
    max_turns_for_context: Optional[int] = Field(default=None, ge=1, le=50)
    show_tool_calls: Optional[bool] = None
    enable_persona_memories: Optional[bool] = None
    # None = keep the current value (partial update); an explicit "" (or any
    # string) overrides it. This is what lets the General settings dialog
    # clear the prompt by saving a blank textarea.
    global_system_prompt: Optional[str] = None
    # Display-only chat-bubble avatar size (docs/feature_avatar_size.md).
    # Strict on purpose: the frontend's <select> can only produce a known
    # name, so anything else is a hand-built request or a stale client, and a
    # 422 beats silently storing a value the stylesheet has no rule for.
    avatar_size: Optional[AvatarSize] = None


class PlaybackSettingsRequest(BaseModel):
    """Playback transport settings from the General settings dialog
    (docs/spec-play-playback-comprehensive.md, R5/R6).

    Section-level partial update: an ABSENT `playback` section in a PUT
    keeps the current values (see update_settings in routers/settings.py)
    — the same philosophy as the `general` section's field-level partial
    update. When the section IS sent, both fields default to False so an
    older client that never heard of them cannot accidentally enable a
    feature that is off by default.
    """
    restart_full_sequence: bool = False
    resume_from_selection: bool = False


class PlaybackSettingsResponse(BaseModel):
    """Playback settings for the frontend. Both keys are always present
    so the frontend's runtime flags have one authoritative source."""
    restart_full_sequence: bool
    resume_from_selection: bool


class SettingsUpdateRequest(BaseModel):
    """Full settings payload from the frontend settings editor."""
    llm: LLMSettingsRequest
    tts: TTSSettingsRequest
    stt: STTSettingsRequest
    general: GeneralSettingsRequest = GeneralSettingsRequest()
    # None = keep the current playback section (partial update at section
    # granularity, like `general` at field granularity). Dialogs that do
    # not edit playback settings never send it; the General dialog always
    # does, carrying both checkboxes.
    playback: Optional[PlaybackSettingsRequest] = None


class LLMSettingsResponse(BaseModel):
    """LLM configuration for the frontend."""
    base_url: str
    model: str
    max_tokens: int
    temperature: float


class TTSSettingsResponse(BaseModel):
    """TTS configuration for the frontend (mirrors TTSSettingsRequest)."""
    enabled: bool
    base_url: Optional[str] = None
    timeout: float
    streaming: bool
    # Always present in the serialized payload so the frontend's runtime
    # flag has one authoritative source (docs/feature_cancel_tts_on_stop.md)
    # — see app.js's startup load and settings.js's save path. Defaulted
    # (like base_url/parameters above) so direct constructions keep working.
    cancel_generation_on_stop: bool = False
    parameters: Dict[str, Any] = Field(default_factory=dict)


class STTSettingsResponse(BaseModel):
    """STT configuration for the frontend."""
    enabled: bool
    base_url: Optional[str] = None
    timeout: float


class GeneralSettingsResponse(BaseModel):
    """General configuration for the frontend."""
    persona_name_mentions: bool
    max_persona_replies: int
    max_turns_for_context: int
    show_tool_calls: bool
    enable_persona_memories: bool
    global_system_prompt: str
    # The same AvatarSize alias GeneralSettingsRequest uses, so this closed set
    # stays one fact in one place and the published schema of GET /api/settings
    # describes the four names the app can actually hold rather than "any
    # string". This strictness documents, it does not defend: the value arrives
    # from a validated GeneralConfig (whose before-validator normalises
    # hand-edited yaml at load), so nothing reachable can violate it. The
    # enforcing layer is the frontend's normalizeAvatarSize(), which is the one
    # that meets strangers — a browser pointed at an older or newer server gets
    # no enum here at all.
    avatar_size: AvatarSize


class SettingsResponse(BaseModel):
    """Full settings payload returned to the frontend."""
    llm: LLMSettingsResponse
    tts: TTSSettingsResponse
    stt: STTSettingsResponse
    general: GeneralSettingsResponse
    playback: PlaybackSettingsResponse


class LLMApiKeySetRequest(BaseModel):
    """Store a new LLM API key from the settings UI.

    Request-only: the response to every key endpoint is
    LLMApiKeyStatusResponse, which carries no key — the value is never
    echoed back over the API surface (docs/feature_api_key.md).
    """
    api_key: str = Field(..., min_length=1, max_length=512)


class LLMApiKeyStatusResponse(BaseModel):
    """Whether an LLM API key is configured, and from which source.

    Deliberately has no key field: GET /api/settings/llm-api-key and the
    set/clear responses ALL return this model, so no endpoint can return
    the key (docs/feature_api_key.md, "never returned by any endpoint").
    """
    configured: bool
    # "env" when TALKWITHME_LLM_API_KEY takes precedence (a deployment
    # override the UI cannot change), "file" when the project-root
    # llm_api_key file is the source, None when no key is configured.
    source: Optional[str] = None


# ---------------------------------------------------------------------------
# Internal models (not exposed over the API)
# ---------------------------------------------------------------------------

class ChatMessage(BaseModel):
    """A single turn in the conversation history."""
    role: Literal["user", "assistant"]
    content: str
    # Which persona produced this message (only set for assistant messages)
    persona: Optional[str] = None
    # The message's persisted UUID, when known. Set by the session manager
    # from the ID passed to add_*_message() and copied from disk by
    # load_room(); enables ID-precise operations such as selective deletion.
    # Optional on purpose: messages created without an ID (legacy test
    # fixtures, in-memory-only turns) keep working unchanged.
    id: Optional[str] = None


# ---------------------------------------------------------------------------
# Chat Room models
# ---------------------------------------------------------------------------

class ChatRoomResponse(BaseModel):
    """A chat room returned to the frontend."""
    name: str
    persona_names: List[str] = Field(default_factory=list)
    echo_chamber: bool = False


class ChatRoomCreateRequest(BaseModel):
    """Create a new chat room."""
    name: str = Field(..., min_length=1, max_length=20)


class AssignPersonasRequest(BaseModel):
    """Assign personas to a chat room."""
    persona_names: List[str] = Field(..., min_length=1)


class EchoChamberRequest(BaseModel):
    """Toggle echo chamber mode for a chat room."""
    echo_chamber: bool
