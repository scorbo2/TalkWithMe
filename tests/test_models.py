"""Tests for app/models.py — API request/response model validation."""

import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from app import config as app_config
from app import models as app_models
from app.models import (
    AssignPersonasRequest,
    AudioUploadRequest,
    ChatRequest,
    ChatRoomCreateRequest,
    EchoChamberRequest,
    GeneralSettingsRequest,
    GeneralSettingsResponse,
    PersonaDetailResponse,
    PersonaResponse,
    SessionPersonasRequest,
    SettingsResponse,
    SettingsUpdateRequest,
    STTRequest,
    TTSSettingsRequest,
    TTSSettingsResponse,
    TTSRequest,
)


class TestChatRequest:
    def test_chat_request_defaults(self):
        req = ChatRequest(message="hello")
        assert req.who_answers == "router"
        assert req.chat_room == "default"
        assert req.message_id is None

    def test_chat_request_empty_message_rejected(self):
        with pytest.raises(ValidationError):
            ChatRequest(message="")

    def test_chat_request_accepts_all_fields(self):
        req = ChatRequest(
            message="hi", who_answers="random", chat_room="TNG", message_id="abc-123"
        )
        assert req.message_id == "abc-123"

    @pytest.mark.parametrize(
        "bad_room",
        ["../outside", "../../outside", "room/name", "bad..room", ""],
        ids=["dotdot", "dotdot-deeper", "slash", "dots", "empty"],
    )
    def test_chat_request_chat_room_outside_alphabet_rejected(self, bad_room):
        # chat_room flows straight into on-disk persistence paths; these
        # spellings are traversal attempts (or an empty string), not typos:
        with pytest.raises(ValidationError, match="Room name may only contain"):
            ChatRequest(message="hi", chat_room=bad_room)

    def test_chat_request_chat_room_accepts_full_alphabet(self):
        req = ChatRequest(message="hi", chat_room="My Room-1_x")
        assert req.chat_room == "My Room-1_x"


class TestSessionPersonasRequest:
    def test_session_personas_request_requires_at_least_one(self):
        with pytest.raises(ValidationError):
            SessionPersonasRequest(active_personas=[])

    def test_session_personas_request_accepts_names(self):
        req = SessionPersonasRequest(active_personas=["Alex", "Luna"])
        assert req.active_personas == ["Alex", "Luna"]


class TestPersonaResponseModels:
    """Persona create/update have no request models (multipart Form/File
    params on the router); the response models are the API contract."""

    def test_persona_response_avatar_image_is_a_presence_flag(self):
        resp = PersonaResponse(
            name="A", description="d", avatar_color="#fff",
            avatar_image=True, tts_capable=False,
        )
        assert resp.avatar_image is True

    def test_persona_detail_response_defaults_for_absent_files(self):
        detail = PersonaDetailResponse(
            name="A", description="", system_prompt="p", router_hints="h",
            avatar_color="#fff", reference_audio_language="en",
        )
        assert detail.avatar_image is False
        assert detail.reference_audio is False
        assert detail.reference_audio_transcript is None
        assert detail.tts_capable is False


class TestTTSRequest:
    def test_tts_request_missing_required_fields_rejected(self):
        with pytest.raises(ValidationError):
            TTSRequest()  # both text and persona_name are required
        with pytest.raises(ValidationError):
            TTSRequest(text="hello")  # persona_name missing

    def test_tts_request_empty_text_rejected(self):
        with pytest.raises(ValidationError):
            TTSRequest(text="", persona_name="Luna")  # min_length=1

    def test_tts_request_valid(self):
        req = TTSRequest(text="hello", persona_name="Luna")
        assert req.persona_name == "Luna"


class TestSTTRequest:
    def test_stt_request_requires_audio(self):
        with pytest.raises(ValidationError):
            STTRequest(audio_base64="")

    def test_stt_request_default_mime_type_is_webm(self):
        req = STTRequest(audio_base64="QUJD")
        assert req.audio_mime_type == "audio/webm"


class TestChatRoomModels:
    def test_chat_room_create_request_name_too_long_rejected(self):
        with pytest.raises(ValidationError):
            ChatRoomCreateRequest(name="x" * 21)

    def test_assign_personas_request_requires_at_least_one(self):
        with pytest.raises(ValidationError):
            AssignPersonasRequest(persona_names=[])

    def test_echo_chamber_request_holds_flag(self):
        assert EchoChamberRequest(echo_chamber=True).echo_chamber is True


class TestAudioUploadRequest:
    def test_audio_upload_request_missing_required_fields_rejected(self):
        with pytest.raises(ValidationError):
            AudioUploadRequest()  # both message_id and audio_base64 are required
        with pytest.raises(ValidationError):
            AudioUploadRequest(message_id="m1")  # audio_base64 missing

    def test_audio_upload_request_mime_type_optional(self):
        req = AudioUploadRequest(message_id="m1", audio_base64="QUJD")
        assert req.mime_type is None


class TestGeneralSettingsRequestPartialUpdate:
    """The general section is a partial update: every field must be
    optional so omitted fields keep their current server-side values."""

    def test_general_settings_request_all_fields_omitted(self):
        req = GeneralSettingsRequest()
        assert req.model_dump() == {
            "persona_name_mentions": None,
            "max_persona_replies": None,
            "max_turns_for_context": None,
            "show_tool_calls": None,
            "enable_persona_memories": None,
            "global_system_prompt": None,
            "avatar_size": None,
        }

    def test_general_settings_request_exclude_none_drops_omitted_fields(self):
        req = GeneralSettingsRequest(show_tool_calls=False)
        dumped = req.model_dump(exclude_none=True)
        assert dumped == {"show_tool_calls": False}

    def test_general_settings_request_omitted_global_prompt_is_dropped(self):
        # Omitted (None) -> absent from the partial-update dump -> the
        # current server-side value is preserved (e.g. a Servers-dialog
        # save must not wipe the prompt).
        req = GeneralSettingsRequest(show_tool_calls=False)
        dumped = req.model_dump(exclude_none=True)
        assert "global_system_prompt" not in dumped

    def test_general_settings_request_explicit_empty_string_clears_global_prompt(self):
        # The inverse matters: a blank textarea sends "" (not None), and
        # "" IS in the partial-update dump — so the dialog can actually
        # clear a previously set prompt.
        req = GeneralSettingsRequest(global_system_prompt="")
        dumped = req.model_dump(exclude_none=True)
        assert dumped == {"global_system_prompt": ""}

    def test_general_settings_request_out_of_range_replies_rejected(self):
        with pytest.raises(ValidationError):
            GeneralSettingsRequest(max_persona_replies=13)

    def test_general_settings_request_out_of_range_context_rejected(self):
        with pytest.raises(ValidationError):
            GeneralSettingsRequest(max_turns_for_context=0)

    def test_general_settings_request_omitted_avatar_size_is_dropped(self):
        # "Keep the current size" is the omission, exactly like every other
        # general field: the Servers dialog sends no general section at all and
        # must not reset the user's avatar size.
        dumped = GeneralSettingsRequest(show_tool_calls=False).model_dump(exclude_none=True)
        assert "avatar_size" not in dumped

    @pytest.mark.parametrize("size", list(app_config.AVATAR_SIZES))
    def test_general_settings_request_known_avatar_sizes_accepted(self, size):
        dumped = GeneralSettingsRequest(avatar_size=size).model_dump(exclude_none=True)
        assert dumped == {"avatar_size": size}

    @pytest.mark.parametrize("size", ["huge", "Medium", "", 0, ["large"]])
    def test_general_settings_request_unknown_avatar_size_rejected(self, size):
        with pytest.raises(ValidationError):
            GeneralSettingsRequest(avatar_size=size)

    def test_general_settings_request_explicit_null_avatar_size_means_omitted(self):
        # An explicit null is NOT "set the size to nothing" — it is the same
        # partial-update sentinel as an absent key, so it must drop out of the
        # merge rather than reach GeneralConfig as invalid data.
        dumped = GeneralSettingsRequest(avatar_size=None).model_dump(exclude_none=True)
        assert "avatar_size" not in dumped


def _general_response(**overrides) -> dict:
    """A complete GeneralSettingsResponse as the router would build it."""
    payload = {
        "persona_name_mentions": True,
        "max_persona_replies": 1,
        "max_turns_for_context": 6,
        "show_tool_calls": True,
        "enable_persona_memories": True,
        "global_system_prompt": "",
        "avatar_size": "medium",
    }
    payload.update(overrides)
    return GeneralSettingsResponse(**payload).model_dump()


class TestGeneralSettingsResponseAvatarSize:
    """GET /api/settings must answer avatar_size with the SAME closed set the
    request accepts (PR #184 review). Typing it as a plain ``str`` made the
    documented contract looser than the enforced one: the OpenAPI schema
    advertised "any string" for a value GeneralConfig can only ever hold as one
    of AVATAR_SIZES."""

    @pytest.mark.parametrize("size", list(app_config.AVATAR_SIZES))
    def test_general_settings_response_serializes_every_known_avatar_size(self, size):
        # GIVEN a size the config layer can legitimately hold (it is in the
        # closed set the request also accepts),
        # WHEN the response model serializes it,
        # THEN it passes through untouched — the response model must never
        # become the thing that turns a valid cosmetic preference into a
        # ResponseValidationError 500 on the whole settings payload.
        assert _general_response(avatar_size=size)["avatar_size"] == size

    @pytest.mark.parametrize("size", ["huge", "Medium", "LARGE", "", None])
    def test_general_response_withAvatarSizeOutsideTheClosedSet_shouldFailValidation(self, size):
        # GIVEN a name the app cannot render (no stylesheet rule behind it) —
        # i.e. an invariant violation somewhere upstream, not user input,
        # WHEN the response model is built with it,
        # THEN it is rejected rather than shipped. Pinning this is what keeps
        # the response side strict: relax avatar_size back to str and this
        # test fails instead of silently re-opening the looser schema.
        with pytest.raises(ValidationError):
            _general_response(avatar_size=size)

    def test_general_settings_response_advertises_the_closed_set_in_its_schema(self):
        # The point of the strict type is the PUBLISHED contract: whoever reads
        # /docs must see the same names the modal's <select> offers, derived
        # from AVATAR_SIZES rather than hand-copied into a schema. Asserted
        # against the generated schema rather than the Python annotation
        # because the schema is what a client actually sees.
        schema = SettingsResponse.model_json_schema()
        general_ref = schema["properties"]["general"]["$ref"].split("/")[-1]

        assert (
            schema["$defs"][general_ref]["properties"]["avatar_size"]["enum"]
            == list(app_config.AVATAR_SIZES)
        )


class TestSettingsUpdateRequest:
    def test_settings_update_request_requires_llm_tts_stt(self):
        with pytest.raises(ValidationError):
            SettingsUpdateRequest(llm={"base_url": "http://x", "model": "m",
                                       "max_tokens": 1, "temperature": 0.5})

    def test_settings_update_request_general_defaults_to_empty_partial_update(self):
        req = SettingsUpdateRequest(
            llm={"base_url": "http://x", "model": "m", "max_tokens": 1, "temperature": 0.5},
            tts={"timeout": 5},
            stt={"timeout": 5},
        )
        # No general section sent: everything stays None -> nothing overrides.
        assert req.general.model_dump(exclude_none=True) == {}


class TestTTSSettingsModels:
    """TTS generification (plan T1): the hard-coded num_steps/
    guidance_scale/seed fields are replaced by a generic, untyped
    parameters map. "No value" is an ABSENT key (the old seed 0->None
    convention is gone)."""

    def test_tts_settings_request_defaults(self):
        req = TTSSettingsRequest(timeout=60)
        assert req.enabled is True
        assert req.base_url == ""
        assert req.streaming is False
        assert req.parameters == {}

    def test_tts_settings_request_timeout_is_required_and_bounded(self):
        with pytest.raises(ValidationError):
            TTSSettingsRequest()  # timeout is required
        with pytest.raises(ValidationError):
            TTSSettingsRequest(timeout=4)   # < 5
        with pytest.raises(ValidationError):
            TTSSettingsRequest(timeout=301)  # > 300

    def test_tts_settings_request_has_no_legacy_parameter_fields(self):
        # The old static fields must be genuinely gone from the schema.
        for legacy_key in ("num_steps", "guidance_scale", "seed"):
            assert legacy_key not in TTSSettingsRequest.model_fields
            assert legacy_key not in TTSSettingsResponse.model_fields

    def test_tts_settings_request_old_shape_degrades_without_error(self):
        # A pre-generification client still POSTs the three static fields.
        # Pydantic ignores unknown fields: they drop out, parameters stays
        # empty, and the save succeeds with engine defaults (plan M2).
        req = TTSSettingsRequest(
            enabled=True, base_url="http://tts:1", timeout=60, streaming=False,
            num_steps=10, guidance_scale=1.5, seed=0,
        )
        assert req.parameters == {}

    def test_tts_settings_request_accepts_mixed_type_parameters(self):
        values = {"num_steps": 16, "guidance_scale": 1.5,
                  "denoise": True, "ode_method": "rk4"}
        req = TTSSettingsRequest(timeout=60, parameters=values)
        assert req.parameters == values

    def test_tts_settings_response_mirrors_request_shape(self):
        resp = TTSSettingsResponse(
            enabled=True, base_url="http://tts:1", timeout=60.0,
            streaming=True, parameters={"seed": 7},
        )
        assert resp.parameters == {"seed": 7}
        assert TTSSettingsResponse(
            enabled=False, base_url=None, timeout=30.0,
            streaming=False,
        ).parameters == {}


# ---------------------------------------------------------------------------
# The Node suites' fixtures vs. the models they claim to be
# ---------------------------------------------------------------------------
#
# Several plain-Node suites hand-build JSON payloads to stand in for API
# responses, and say so in a comment ("... matching PersonaResponse in
# app/models.py"). Those claims rot: PersonaResponse grew has_reference_audio /
# has_reference_transcript for issue #164 and every fixture stayed behind, and
# two of them carried an allow_tool_calls the summary endpoint never sends. A
# fixture that lies about the payload is worse than a thin one — the next test
# written against it reads a field the browser will never receive.
#
# So the claims are checked instead of remembered. Nothing here names a fixture,
# a file, or a field: the fixtures announce themselves by their own docstring,
# and the field list comes from the live model.

_TESTS_DIR = Path(__file__).resolve().parent

#: A JSDoc comment naming an app/models.py class, glued to the function whose
#: single `return { ... }` literal is the fixture it describes.
_FIXTURE_CLAIM_RE = re.compile(
    r"/\*\*(?P<claim>(?:(?!\*/)[\s\S])*?)\*/\s*"
    r"function\s+(?P<name>\w+)\s*\([^)]*\)\s*\{\s*"
    r"return\s*\{(?P<body>[\s\S]*?)\n\s*\};?\s*\}"
)

#: Both word orders in the wild: "... matching PersonaResponse in
#: app/models.py" and "... (app/models.py SettingsResponse)".
_MODEL_NAME_RES = (
    re.compile(r"(\w+)\s+in\s+app/models\.py"),
    re.compile(r"app/models\.py\s+(\w+)"),
)

def _claimed_model(claim: str):
    """The app/models.py class a docstring names, or None for other comments."""
    for pattern in _MODEL_NAME_RES:
        match = pattern.search(claim)
        if match:
            return match.group(1)
    return None


_ENTRY_HEAD_RE = re.compile(r'''^("?)([A-Za-z_$][\w$]*)\1\s*(:?)''')


def _top_level_entries(literal_body: str) -> list:
    """The object literal's body split between its TOP-LEVEL entries only.

    Commas and braces inside string literals are invisible to the split: a
    persona's ``system_prompt`` is "You are Al, a test persona.", and a naive
    comma split turned "a test persona." into a second entry — and its leading
    word into a phantom field the model was then blamed for lacking.
    """
    entries = []
    current = []
    depth = 0
    quote = None
    escaped = False
    for char in literal_body:
        if quote:
            current.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
            continue
        if char in "\"'":
            quote = char
            current.append(char)
            continue
        if char in "{[(":
            depth += 1
        elif char in ")]}":
            depth -= 1
        if char == "," and depth == 0:
            entries.append("".join(current))
            current = []
        else:
            current.append(char)
    entries.append("".join(current))
    return entries


def _top_level_keys(literal_body: str) -> list:
    """Keys of an object literal body, ignoring anything nested inside them.

    Entry-splitting rather than a flat ``word:`` scan, for two reasons: the
    settings fixture nests four whole models (a flat scan would report their
    inner fields as top-level ones), and the persona fixtures use ES6 shorthand
    (``name,`` — no colon at all), which a ``word:`` scan would not see and
    would therefore forgive if a fixture dropped the field outright.

    A spread entry (``...overrides``) contributes no key: its shape is whatever
    the caller passed, and the fixture's own literal is what makes the claim.
    """
    keys = []
    for entry in _top_level_entries(literal_body):
        text = entry.strip()
        if not text or text.startswith("..."):
            continue
        head = _ENTRY_HEAD_RE.match(text)
        if not head:
            continue
        # ``key: value`` is a key; a bare ``key`` is shorthand for key: key.
        # Either way the name is what the model must declare.
        keys.append(head.group(2))
    return keys


def _js_fixture_claims() -> list:
    """[(file, fixture function, claimed model, top-level keys)] over tests/*.js."""
    claims = []
    for js_file in sorted(_TESTS_DIR.glob("test_*.js")):
        source = js_file.read_text(encoding="utf-8")
        for match in _FIXTURE_CLAIM_RE.finditer(source):
            model_name = _claimed_model(match.group("claim"))
            if not model_name:
                continue
            claims.append(
                {
                    "file": js_file.name,
                    "fixture": match.group("name"),
                    "model": model_name,
                    "keys": _top_level_keys(match.group("body")),
                }
            )
    return claims


_JS_FIXTURE_CLAIMS = _js_fixture_claims()


def _claim_params():
    return [
        pytest.param(claim, id=f"{claim['file']}::{claim['fixture']}")
        for claim in _JS_FIXTURE_CLAIMS
    ]


class TestJsFixtureModelContract:
    """A Node fixture that claims a response model must actually match it."""

    def test_the_scraper_found_every_file_that_claims_a_model_shape(self):
        # Vacuity fence: a fixture whose comment drifts into a shape this
        # scraper no longer recognises would simply vanish from the list below
        # and the suite would go green around it. Any file still claiming a
        # model shape in a comment must therefore be represented here.
        claiming_files = set()
        fixture_files = {claim["file"] for claim in _JS_FIXTURE_CLAIMS}
        for js_file in sorted(_TESTS_DIR.glob("test_*.js")):
            if "app/models.py" in js_file.read_text(encoding="utf-8"):
                claiming_files.add(js_file.name)
        unrecognised = claiming_files - fixture_files
        assert not unrecognised, (
            f"{sorted(unrecognised)} mention app/models.py but yielded no "
            "scraped fixture — the docstring format changed and this contract "
            "is now silently skipping them"
        )

    @pytest.mark.parametrize("claim", _claim_params())
    def test_js_fixture_keys_match_the_model_they_claim(self, claim):
        model = getattr(app_models, claim["model"], None)
        assert model is not None, (
            f"{claim['file']}::{claim['fixture']} claims {claim['model']}, "
            "which app/models.py no longer defines"
        )
        assert set(model.model_fields), (
            f"{claim['model']} has no fields — nothing to compare against"
        )

        # Given the fixture's own top-level keys and the model's fields,
        # THEN neither may hold a name the other does not: a missing key is a
        # fixture that never saw a new field, an extra one is a payload the
        # server would never send (and that a test could still read).
        assert set(claim["keys"]) == set(model.model_fields), (
            f"{claim['file']}::{claim['fixture']} is not a "
            f"{claim['model']} payload — "
            f"missing from the fixture: {sorted(set(model.model_fields) - set(claim['keys']))}, "
            f"not in the model: {sorted(set(claim['keys']) - set(model.model_fields))}"
        )
