"""Tests for app/config.py — model validation and YAML load/save behaviour."""

import ast
import re
from pathlib import Path

import logging

import yaml

import pytest
from pydantic import ValidationError

from app.services import persona_store

from app import config as app_config
from app.config import (
    AppSettings,
    ChatRoom,
    ChatRoomsConfig,
    GeneralConfig,
    LLMSettings,
    MCPServerConfig,
    Persona,
    PersonasConfig,
    STTConfig,
    TTSConfig,
)
from tests.factories import make_chatrooms, make_personas, make_settings


# ---------------------------------------------------------------------------
# TTS / STT is_active semantics
# ---------------------------------------------------------------------------

class TestTTSConfigIsActive:
    def test_tts_config_enabled_without_base_url_is_not_active(self):
        assert TTSConfig(enabled=True).is_active is False

    def test_tts_config_disabled_with_base_url_is_not_active(self):
        assert TTSConfig(enabled=False, base_url="http://tts:1").is_active is False

    def test_tts_config_enabled_with_base_url_is_active(self):
        assert TTSConfig(enabled=True, base_url="http://tts:1").is_active is True

    def test_tts_config_blank_base_url_is_normalized_to_none(self):
        cfg = TTSConfig(enabled=True, base_url="   ")
        assert cfg.base_url is None
        assert cfg.is_active is False

    def test_tts_config_trailing_slash_is_stripped_from_base_url(self):
        cfg = TTSConfig(enabled=True, base_url="http://tts:1/")
        assert cfg.base_url == "http://tts:1"
        assert cfg.is_active is True

    def test_tts_config_whitespace_and_trailing_slashes_are_stripped(self):
        cfg = TTSConfig(enabled=True, base_url="  http://tts:1//  ")
        assert cfg.base_url == "http://tts:1"

    def test_tts_config_trailing_slash_of_path_is_stripped_but_path_kept(self):
        cfg = TTSConfig(enabled=True, base_url="http://tts:1/tts/")
        assert cfg.base_url == "http://tts:1/tts"

    def test_tts_config_slash_only_base_url_is_normalized_to_none(self):
        cfg = TTSConfig(enabled=True, base_url="///")
        assert cfg.base_url is None
        assert cfg.is_active is False


# ---------------------------------------------------------------------------
# TTS generic parameters (TTS generification, plan T1/T2)
# ---------------------------------------------------------------------------

class TestTTSConfigParameters:
    """The hard-coded num_steps/guidance_scale/seed fields are gone, replaced
    by an untyped parameters map; legacy keys fold in on load."""

    def test_tts_config_parameters_default_to_empty_dict(self):
        assert TTSConfig().parameters == {}

    def test_tts_config_has_no_legacy_parameter_fields(self):
        cfg = TTSConfig()
        for legacy_key in ("num_steps", "guidance_scale", "seed"):
            assert not hasattr(cfg, legacy_key)

    @pytest.mark.parametrize("values", [
        {"num_steps": "lots", "guidance_scale": "1.5-ish"},
        {"seed": True, "exaggeration": [1, 2], "cfg_weight": {"a": 1}},
        {"num_steps": 16, "ode_method": "rk4"},
        {},
    ])
    def test_tts_config_parameters_pass_values_through_untouched(self, values):
        # Deliberately untyped: type enforcement happens at settings-save
        # time (T7) and in the server's own 422s, never at model level.
        assert TTSConfig(parameters=values).parameters == values

    def test_tts_config_non_dict_parameters_warns_and_resets(self, caplog):
        with caplog.at_level(logging.WARNING):
            cfg = TTSConfig(parameters=["num_steps", 10])
        assert cfg.parameters == {}
        assert "tts.parameters" in caplog.text

    def test_tts_config_legacy_keys_alone_are_folded_and_logged(self, caplog):
        with caplog.at_level(logging.INFO):
            cfg = TTSConfig(
                enabled=True, base_url="http://tts:1",
                num_steps=14, guidance_scale=1.5, seed=999,
            )
        assert cfg.parameters == {"num_steps": 14, "guidance_scale": 1.5, "seed": 999}
        assert "folded legacy TTS keys" in caplog.text

    def test_tts_config_legacy_null_and_seed_zero_are_omitted(self):
        # "Absent key = engine decides": null never migrates, and seed 0 is
        # the old UI's "no seed" encoding — the same value, new spelling.
        assert TTSConfig(num_steps=10, seed=None).parameters == {"num_steps": 10}
        assert TTSConfig(seed=0).parameters == {}

    def test_tts_config_legacy_null_values_are_omitted_from_the_fold(self):
        cfg = TTSConfig(num_steps=None, guidance_scale=1.5, seed=None)
        assert cfg.parameters == {"guidance_scale": 1.5}

    def test_tts_config_parameters_present_wins_over_legacy_with_warning(self, caplog):
        with caplog.at_level(logging.WARNING):
            cfg = TTSConfig(parameters={"num_steps": 32}, num_steps=10, seed=5)
        assert cfg.parameters == {"num_steps": 32}
        assert "legacy" in caplog.text

    def test_tts_config_new_shape_does_not_warn(self, caplog):
        with caplog.at_level(logging.WARNING):
            TTSConfig(parameters={"num_steps": 32})
        assert "legacy" not in caplog.text


class TestLoadSettingsTTSLegacyMigration:
    """End-to-end through the YAML layer: a legacy settings.yaml loads with
    the values folded into tts.parameters (plan T2, M2 acceptance)."""

    @staticmethod
    def _write(tmp_path, tts_yaml):
        path = tmp_path / "settings.yaml"
        path.write_text(f"tts:\n{tts_yaml}")
        return path

    def test_legacy_block_folds_into_parameters(self, tmp_path):
        path = self._write(tmp_path,
            "  enabled: true\n  base_url: http://tts:1\n  num_steps: 14\n"
            "  guidance_scale: 1.5\n  seed: 999\n  timeout: 120.0\n  streaming: true\n")

        settings = app_config.load_settings(path)

        assert settings.tts.enabled is True
        assert settings.tts.base_url == "http://tts:1"
        assert settings.tts.timeout == 120.0
        assert settings.tts.streaming is True
        assert settings.tts.parameters == {
            "num_steps": 14, "guidance_scale": 1.5, "seed": 999}

    def test_legacy_seed_null_is_omitted_from_parameters(self, tmp_path):
        # The exact shape a pre-generification TalkWithMe writes today.
        path = self._write(tmp_path,
            "  enabled: true\n  base_url: http://tts:1\n  num_steps: 14\n"
            "  guidance_scale: 1.5\n  seed: null\n  timeout: 120.0\n  streaming: true\n")

        settings = app_config.load_settings(path)

        assert settings.tts.parameters == {"num_steps": 14, "guidance_scale": 1.5}
        assert "seed" not in settings.tts.parameters

    def test_partial_legacy_block_migrates_only_present_keys(self, tmp_path):
        path = self._write(tmp_path, "  enabled: true\n  seed: 42\n")

        assert app_config.load_settings(path).tts.parameters == {"seed": 42}

    def test_parameters_present_wins_and_legacy_keys_are_ignored(self, tmp_path, caplog):
        path = self._write(tmp_path,
            "  enabled: true\n  base_url: http://tts:1\n"
            "  num_steps: 10\n  seed: 5\n"
            "  parameters:\n    num_steps: 32\n    seed: 7\n")

        with caplog.at_level(logging.WARNING):
            settings = app_config.load_settings(path)

        assert settings.tts.parameters == {"num_steps": 32, "seed": 7}
        assert "legacy" in caplog.text

    def test_new_shape_with_parameters_does_not_warn(self, tmp_path, caplog):
        path = self._write(tmp_path,
            "  enabled: true\n  base_url: http://tts:1\n"
            "  parameters:\n    num_steps: 32\n")

        with caplog.at_level(logging.WARNING):
            settings = app_config.load_settings(path)

        assert settings.tts.parameters == {"num_steps": 32}
        assert "legacy" not in caplog.text

    def test_migration_is_idempotent_and_save_rewrites_the_new_shape(self, tmp_path, caplog):
        path = tmp_path / "settings.yaml"
        path.write_text(
            "tts:\n  enabled: true\n  base_url: http://tts:1\n"
            "  num_steps: 14\n  guidance_scale: 1.5\n  seed: null\n"
        )

        first = app_config.load_settings(path)
        # Reloading the still-legacy file folds the same values again — the
        # migration is a pure function of the file content.
        second = app_config.load_settings(path)
        assert first.tts.parameters == second.tts.parameters == {
            "num_steps": 14, "guidance_scale": 1.5}

        # A settings save rewrites the file in the new shape ...
        app_config.save_settings(first, path)
        on_disk = yaml.safe_load(path.read_text())["tts"]
        assert on_disk["parameters"] == {"num_steps": 14, "guidance_scale": 1.5}
        assert not any(k in on_disk for k in ("num_steps", "guidance_scale", "seed"))

        # ... and reloading it is clean (no legacy keys, no warnings).
        with caplog.at_level(logging.WARNING):
            reloaded = app_config.load_settings(path)
        assert reloaded.tts.parameters == {"num_steps": 14, "guidance_scale": 1.5}
        assert "legacy" not in caplog.text


class TestSTTConfigIsActive:
    def test_stt_config_enabled_without_base_url_is_not_active(self):
        assert STTConfig(enabled=True).is_active is False

    def test_stt_config_disabled_with_base_url_is_not_active(self):
        assert STTConfig(enabled=False, base_url="http://stt:1").is_active is False

    def test_stt_config_enabled_with_base_url_is_active(self):
        assert STTConfig(enabled=True, base_url="http://stt:1").is_active is True

    def test_stt_config_blank_base_url_is_normalized_to_none(self):
        cfg = STTConfig(enabled=True, base_url="")
        assert cfg.base_url is None
        assert cfg.is_active is False

    def test_stt_config_trailing_slash_is_stripped_from_base_url(self):
        cfg = STTConfig(enabled=True, base_url="http://stt:1/")
        assert cfg.base_url == "http://stt:1"
        assert cfg.is_active is True

    def test_stt_config_whitespace_and_trailing_slashes_are_stripped(self):
        cfg = STTConfig(enabled=True, base_url="  http://stt:1//  ")
        assert cfg.base_url == "http://stt:1"

    def test_stt_config_trailing_slash_of_path_is_stripped_but_path_kept(self):
        cfg = STTConfig(enabled=True, base_url="http://stt:1/stt/")
        assert cfg.base_url == "http://stt:1/stt"

    def test_stt_config_slash_only_base_url_is_normalized_to_none(self):
        cfg = STTConfig(enabled=True, base_url="///")
        assert cfg.base_url is None
        assert cfg.is_active is False


# ---------------------------------------------------------------------------
# GeneralConfig bounds
# ---------------------------------------------------------------------------

class TestGeneralConfigBounds:
    @pytest.mark.parametrize("value", [0, 13, -1])
    def test_general_config_max_persona_replies_out_of_range_rejected(self, value):
        with pytest.raises(ValidationError):
            GeneralConfig(max_persona_replies=value)

    @pytest.mark.parametrize("value", [1, 12])
    def test_general_config_max_persona_replies_in_range_accepted(self, value):
        assert GeneralConfig(max_persona_replies=value).max_persona_replies == value

    @pytest.mark.parametrize("value", [0, 51])
    def test_general_config_max_turns_for_context_out_of_range_rejected(self, value):
        with pytest.raises(ValidationError):
            GeneralConfig(max_turns_for_context=value)

    def test_general_config_global_system_prompt_defaults_to_empty_string(self):
        # Empty string, not None: the chat router appends it only when
        # non-blank, and settings.yaml round-trips it as a plain string.
        assert GeneralConfig().global_system_prompt == ""

    def test_general_config_global_system_prompt_accepts_multiline_text(self):
        cfg = GeneralConfig(global_system_prompt="Line one.\nLine two.")
        assert cfg.global_system_prompt == "Line one.\nLine two."

    def test_general_config_bare_yaml_null_global_system_prompt_coerced_to_empty_string(self):
        # A hand-edited bare "global_system_prompt:" key is YAML null. The
        # field is a plain str, so null must degrade to "" (feature off)
        # rather than failing app startup with a ValidationError.
        cfg = GeneralConfig(global_system_prompt=None)
        assert cfg.global_system_prompt == ""


class TestGeneralConfigEnablePersonaMemories:
    """general.enable_persona_memories is a STRICT boolean (docs/
    feature_persona_memory.md): pydantic's lax coercion would silently turn
    the hand-edited string "false" into False, so the validator intercepts
    non-booleans first — warning and falling back to the default (true)."""

    def test_enable_persona_memories_defaults_to_true(self):
        assert GeneralConfig().enable_persona_memories is True

    @pytest.mark.parametrize("value", [True, False])
    def test_enable_persona_memories_valid_booleans_preserved(self, value):
        assert GeneralConfig(enable_persona_memories=value).enable_persona_memories is value

    @pytest.mark.parametrize("value", ["false", "true", "0", "1", 0, 1, None, "yes", []])
    def test_enable_persona_memories_non_bool_warns_and_falls_back_to_true(self, value, caplog):
        with caplog.at_level(logging.WARNING):
            cfg = GeneralConfig(enable_persona_memories=value)
        assert cfg.enable_persona_memories is True
        assert "invalid general.enable_persona_memories" in caplog.text

    def test_enable_persona_memories_key_absent_keeps_default_without_warning(self, caplog):
        with caplog.at_level(logging.WARNING):
            cfg = GeneralConfig(show_tool_calls=False)
        assert cfg.enable_persona_memories is True
        assert "enable_persona_memories" not in caplog.text


class TestGeneralConfigAvatarSize:
    """general.avatar_size is display-only (docs/feature_avatar_size.md) and a
    closed set: the stylesheet has exactly one rule per name, so a hand-edited
    typo must degrade to the historical size, never reach the frontend as a
    name with no rule behind it — and never abort startup over a cosmetic
    preference either."""

    def test_avatar_size_defaults_to_medium(self):
        # "medium" is the size the UI shipped with before the option existed,
        # so a settings.yaml that never mentions it renders unchanged.
        assert GeneralConfig().avatar_size == app_config.DEFAULT_AVATAR_SIZE == "medium"

    @pytest.mark.parametrize("size", list(app_config.AVATAR_SIZES))
    def test_avatar_size_known_names_preserved(self, size):
        assert GeneralConfig(avatar_size=size).avatar_size == size

    @pytest.mark.parametrize("size", ["huge", "Medium", "big", "", None, 0, [], "MEDIA"])
    def test_avatar_size_unknown_value_warns_and_falls_back_to_medium(self, size, caplog):
        with caplog.at_level(logging.WARNING):
            cfg = GeneralConfig(avatar_size=size)
        assert cfg.avatar_size == "medium"
        assert "invalid general.avatar_size" in caplog.text

    def test_avatar_size_typo_never_raises_so_startup_survives(self, caplog):
        # The Literal type alone would make "avatar_size: Large" a
        # ValidationError and take the whole app down; the before-validator
        # must catch it first. Reaching the assert IS the pass condition.
        with caplog.at_level(logging.WARNING):
            cfg = GeneralConfig(avatar_size="Large")
        assert cfg.avatar_size == "medium"

    def test_avatar_size_key_absent_keeps_default_without_warning(self, caplog):
        with caplog.at_level(logging.WARNING):
            cfg = GeneralConfig(show_tool_calls=False)
        assert cfg.avatar_size == "medium"
        assert "avatar_size" not in caplog.text

    def test_avatar_size_warning_names_the_offending_value(self, caplog):
        # The app carries on silently, so the log is the only clue that the
        # user's setting was ignored — it must quote what they wrote.
        with caplog.at_level(logging.WARNING):
            GeneralConfig(avatar_size="ginormous")
        assert "ginormous" in caplog.text


# ---------------------------------------------------------------------------
# The avatar-size name list is a contract spread over four files that never
# import each other (docs/feature_avatar_size.md). tests/test_avatar_size.js
# cross-checks three of them (the <select>, state.js, style.css) but it is a
# plain-Node suite: it cannot open app/config.py, so the API side of the list
# is invisible to it. These two checks are the missing links — a name added to
# the modal and the stylesheet but not to AVATAR_SIZES leaves BOTH suites green
# while every save of that size 422s and the user's avatar silently stays at
# the default. (Adding "x-large" is exactly the commit that would have shipped
# that drift.)
# ---------------------------------------------------------------------------

_REPO_ROOT = Path(__file__).resolve().parent.parent
_AVATAR_SELECT_ID = "gsf-avatar-size"


def _modal_select_avatar_sizes() -> list:
    """The <option> values the General settings modal actually offers."""
    html = (_REPO_ROOT / "templates" / "index.html").read_text(encoding="utf-8")
    select = re.search(
        rf'<select id="{_AVATAR_SELECT_ID}">(.*?)</select>', html, re.DOTALL
    )
    assert select, (
        f"templates/index.html has no <select id=\"{_AVATAR_SELECT_ID}\"> — the "
        "General settings modal lost its Avatar Size field, and this check "
        "would otherwise pass on an empty list"
    )
    sizes = re.findall(r'<option value="([^"]*)"', select.group(1))
    assert sizes, f"the {_AVATAR_SELECT_ID} <select> has no <option value=...>"
    return sizes


def _frontend_avatar_sizes() -> list:
    """The AVATAR_SIZES literal in static/state.js."""
    js = (_REPO_ROOT / "static" / "state.js").read_text(encoding="utf-8")
    declaration = re.search(r"const AVATAR_SIZES = \[([^\]]*)\];", js)
    assert declaration, (
        "static/state.js no longer declares AVATAR_SIZES as a literal array — "
        "the scraper would report an empty list and the comparison below "
        "would be vacuously green"
    )
    return re.findall(r'"([^"]*)"', declaration.group(1))


class TestAvatarSizeNameContract:
    """app/config.py must name exactly the sizes the UI can produce, in order."""

    def test_avatar_sizes_match_the_modal_select(self):
        assert list(app_config.AVATAR_SIZES) == _modal_select_avatar_sizes()

    def test_avatar_sizes_match_the_frontend_name_list(self):
        assert list(app_config.AVATAR_SIZES) == _frontend_avatar_sizes()

    def test_default_avatar_size_is_a_known_name(self):
        # DEFAULT_AVATAR_SIZE is what a typo and a keyless settings.yaml both
        # resolve to; a default outside the set would make the fallback itself
        # the thing the stylesheet has no rule for.
        assert app_config.DEFAULT_AVATAR_SIZE in app_config.AVATAR_SIZES


# ---------------------------------------------------------------------------
# MCP server config validation
# ---------------------------------------------------------------------------

class TestMCPServerConfig:
    def test_mcp_server_config_schemeless_url_rejected(self):
        with pytest.raises(ValidationError, match="must start with http"):
            MCPServerConfig(name="broken", url="localhost:9000")

    @pytest.mark.parametrize("url", ["http://mcp:9000", "https://mcp.example.com/rpc"])
    def test_mcp_server_config_valid_schemes_accepted(self, url):
        assert MCPServerConfig(name="ok", url=url).url == url

    @pytest.mark.parametrize("timeout", [0, -1, 301])
    def test_mcp_server_config_timeout_out_of_range_rejected(self, timeout):
        with pytest.raises(ValidationError):
            MCPServerConfig(name="ok", url="http://mcp:9000", timeout=timeout)

    def test_mcp_server_config_default_timeout_is_ten_seconds(self):
        assert MCPServerConfig(name="ok", url="http://mcp:9000").timeout == 10.0

    # -- allowed_personas (issue #138) --

    def test_allowed_personas_defaults_to_empty(self):
        assert MCPServerConfig(name="ok", url="http://mcp:9000").allowed_personas == []

    def test_empty_allowlist_allows_everyone(self):
        server = MCPServerConfig(name="open", url="http://mcp:9000")
        assert server.allows("Anyone") is True
        assert server.allows("Nobody") is True

    def test_allowlist_allows_only_listed_personas(self):
        server = MCPServerConfig(
            name="restricted", url="http://mcp:9000",
            allowed_personas=["SIP-Expert", "IP-Expert"],
        )
        assert server.allows("SIP-Expert") is True
        assert server.allows("IP-Expert") is True

    def test_allowlist_bareYamlKey_parsesAsNone_isTreatedAsEmpty(self):
        # A bare "allowed_personas:" key in settings.yaml (no value)
        # parses as None. It must mean "open to all" exactly like the
        # missing key does — a ValidationError here would crash startup
        # on a config the issue's contract calls "empty = open to all".
        server = MCPServerConfig(
            name="ok", url="http://mcp:9000", allowed_personas=None,
        )
        assert server.allowed_personas == []
        assert server.allows("Anyone") is True

    def test_allowlist_rejects_unlisted_persona_with_case_sensitive_match(self):
        # Persona identity is exact-match everywhere in the app; the
        # allowlist must not silently accept a near miss like "sip-expert".
        server = MCPServerConfig(
            name="restricted", url="http://mcp:9000",
            allowed_personas=["SIP-Expert"],
        )
        assert server.allows("sip-expert") is False
        assert server.allows("SIP-Expert2") is False


# ---------------------------------------------------------------------------
# Persona model
# ---------------------------------------------------------------------------

class TestPersona:
    """The persona axis of TTS capability: files only, never engine policy.

    Issue #164: demanding a transcript here silenced every persona on the four
    tts-serve engines that never accept one. Whether a transcript is required
    is decided from the capabilities document at synthesis time (see
    tests/test_tts_stt_clients.py + tests/test_routers_tts_stt.py).
    """

    def test_tts_capable_needs_only_the_reference_clip(self):
        assert Persona(name="A", system_prompt="p").tts_capable is False
        assert Persona(name="A", system_prompt="p", reference_audio="a.wav").tts_capable is True

    def test_tts_capable_with_transcript_present_is_also_true(self):
        # The transcript never ADDS capability (a clip is required either way);
        # asserting the pair keeps that from being read backwards.
        assert (
            Persona(name="A", system_prompt="p", reference_audio="a.wav",
                    reference_audio_transcript="a.txt")
            .tts_capable
            is True
        )

    def test_transcript_without_a_clip_is_not_tts_capable(self):
        # A transcript of a clip that does not exist is nothing to clone from.
        assert (
            Persona(name="A", system_prompt="p", reference_audio_transcript="a.txt")
            .tts_capable
            is False
        )


class TestPersonaMemorySize:
    """Persona.memory_size bounds: 0 is a legal "memory disabled" value,
    16384 is the hard cap (docs/feature_persona_memory.md). The ge/le
    constraints are a safety net — persona_store sanitizes frontmatter and
    the router validates form input before this model is constructed."""

    def test_persona_memory_size_defaults_to_8192(self):
        assert Persona(name="A", system_prompt="p").memory_size == 8192

    @pytest.mark.parametrize("value", [0, 1, 4096, 8192, 16384])
    def test_persona_memory_size_in_range_accepted(self, value):
        assert Persona(name="A", system_prompt="p", memory_size=value).memory_size == value

    @pytest.mark.parametrize("value", [-1, 16385])
    def test_persona_memory_size_out_of_range_rejected(self, value):
        with pytest.raises(ValidationError):
            Persona(name="A", system_prompt="p", memory_size=value)


# ---------------------------------------------------------------------------
# Personas directory resolution
# ---------------------------------------------------------------------------

class TestGetPersonasDirectory:
    def test_defaults_to_project_root_personas(self, tmp_project_root):
        # The autouse settings cache has no personas_directory configured.
        assert app_config.get_personas_directory() == tmp_project_root / "Personas"

    def test_relative_path_resolves_against_project_root(self, tmp_project_root, monkeypatch):
        monkeypatch.setattr(
            app_config, "_settings_cache",
            make_settings(general=GeneralConfig(personas_directory="custom/personas")),
        )
        assert app_config.get_personas_directory() == tmp_project_root / "custom/personas"

    def test_absolute_path_used_verbatim(self, tmp_path, monkeypatch):
        monkeypatch.setattr(
            app_config, "_settings_cache",
            make_settings(general=GeneralConfig(personas_directory=str(tmp_path / "elsewhere"))),
        )
        assert app_config.get_personas_directory() == tmp_path / "elsewhere"


# ---------------------------------------------------------------------------
# load_personas() startup decision matrix
# ---------------------------------------------------------------------------

class TestLoadPersonasDecisionMatrix:
    """personas.yaml / personas.yaml.example vs the Personas directory:
    which one wins, when?"""

    def test_legacy_yaml_only_is_migrated_once(self, tmp_project_root):
        (tmp_project_root / "personas.yaml").write_text(
            "personas:\n  - name: Fresh\n    system_prompt: p\n"
        )
        cfg = app_config.load_personas()
        assert [p.name for p in cfg.personas] == ["Fresh"]
        # The YAML is renamed (never deleted) so the migration runs once.
        assert not (tmp_project_root / "personas.yaml").exists()
        assert (tmp_project_root / "personas.yaml.bak").exists()
        assert (tmp_project_root / "Personas" / "Fresh" / "prompt.md").exists()

    def test_directory_and_yaml_prefers_directory_and_warns(self, tmp_project_root, caplog):
        (tmp_project_root / "personas.yaml").write_text(
            "personas:\n  - name: Stale\n    system_prompt: p\n"
        )
        persona_dir = tmp_project_root / "Personas" / "Fresh"
        persona_dir.mkdir(parents=True)
        persona_dir.joinpath("prompt.md").write_text(
            "---\ndescription: fresh\nrouter_hints: h\navatar_color: '#888888'\n"
            "allow_tool_calls: false\n---\n\nYou are Fresh.\n"
        )
        with caplog.at_level(logging.WARNING):
            cfg = app_config.load_personas()
        assert [p.name for p in cfg.personas] == ["Fresh"]
        # The YAML is IGNORED, not renamed or deleted.
        assert (tmp_project_root / "personas.yaml").exists()
        assert not (tmp_project_root / "personas.yaml.bak").exists()
        assert "IGNORED" in caplog.text

    def test_malformed_legacy_yaml_aborts_startup(self, tmp_project_root):
        (tmp_project_root / "personas.yaml").write_text("personas: [\n")
        with pytest.raises(persona_store.PersonaMigrationError):
            app_config.load_personas()
        # The YAML survives for the next attempt.
        assert (tmp_project_root / "personas.yaml").exists()
        # And no partial directory is left behind.
        assert not (tmp_project_root / "Personas").exists()

    def test_example_only_no_directory_seeds_examples_read_only(self, tmp_project_root):
        (tmp_project_root / "personas.yaml.example").write_text(
            "personas:\n  - name: Alex\n    system_prompt: p\n"
        )
        cfg = app_config.load_personas()
        assert [p.name for p in cfg.personas] == ["Alex"]
        assert (tmp_project_root / "Personas" / "Alex" / "prompt.md").exists()
        # The example is a tracked template: seeded but never renamed or
        # modified — no .bak, no deletion.
        assert (tmp_project_root / "personas.yaml.example").exists()
        assert not (tmp_project_root / "personas.yaml.example.bak").exists()

    def test_example_ignored_silently_when_directory_populated(self, tmp_project_root, caplog):
        (tmp_project_root / "personas.yaml.example").write_text(
            "personas:\n  - name: Stale\n    system_prompt: p\n"
        )
        persona_dir = tmp_project_root / "Personas" / "Fresh"
        persona_dir.mkdir(parents=True)
        persona_dir.joinpath("prompt.md").write_text(
            "---\ndescription: fresh\nrouter_hints: h\navatar_color: '#888888'\n"
            "allow_tool_calls: false\n---\n\nYou are Fresh.\n"
        )
        with caplog.at_level(logging.WARNING):
            cfg = app_config.load_personas()
        assert [p.name for p in cfg.personas] == ["Fresh"]
        # The example is install furniture, not user data: it is ignored
        # WITHOUT the "IGNORED" warning that a stray legacy file gets.
        assert (tmp_project_root / "personas.yaml.example").exists()
        assert "IGNORED" not in caplog.text

    def test_example_not_reseeded_into_existing_empty_directory(self, tmp_project_root):
        # The seed gate is "directory does not exist", not "directory is
        # empty": deleting every persona via the editor leaves an empty
        # Personas/ dir, and the stock examples must not resurrect.
        (tmp_project_root / "personas.yaml.example").write_text(
            "personas:\n  - name: Alex\n    system_prompt: p\n"
        )
        (tmp_project_root / "Personas").mkdir()
        cfg = app_config.load_personas()
        assert cfg.personas == []
        assert not (tmp_project_root / "Personas" / "Alex").exists()
        assert (tmp_project_root / "personas.yaml.example").exists()

    def test_legacy_yaml_wins_over_example_when_no_directory(self, tmp_project_root):
        (tmp_project_root / "personas.yaml").write_text(
            "personas:\n  - name: User\n    system_prompt: p\n"
        )
        (tmp_project_root / "personas.yaml.example").write_text(
            "personas:\n  - name: Alex\n    system_prompt: p\n"
        )
        cfg = app_config.load_personas()
        # User data beats the template: only the legacy persona is created.
        assert [p.name for p in cfg.personas] == ["User"]
        # The legacy file took the classic migration (rename to .bak)...
        assert not (tmp_project_root / "personas.yaml").exists()
        assert (tmp_project_root / "personas.yaml.bak").exists()
        # ...while the template was left alone.
        assert (tmp_project_root / "personas.yaml.example").exists()


# ---------------------------------------------------------------------------
# Loading: missing files fall back to defaults
# ---------------------------------------------------------------------------

class TestLoadingFallbacks:
    def test_load_settings_missing_file_returns_defaults(self, tmp_path):
        settings = app_config.load_settings(tmp_path / "nope.yaml")
        assert settings.llm.base_url == "http://localhost:8080"
        assert settings.mcp.servers == []

    def test_load_personas_no_yaml_no_directory_creates_empty_dir(self, tmp_project_root):
        # Neither personas.yaml nor a Personas directory exists: the app must
        # not crash — it logs an error, creates the directory, and starts empty.
        cfg = app_config.load_personas()
        assert cfg.personas == []
        assert (tmp_project_root / "Personas").is_dir()

    def test_load_chatrooms_missing_file_returns_empty(self, tmp_path):
        cfg = app_config.load_chatrooms(tmp_path / "nope.yaml")
        assert cfg.chat_rooms == []
        # Pre-flag files must load as "echo off" for the default room too.
        assert cfg.default_echo_chamber is False

    def test_load_settings_empty_file_returns_defaults(self, tmp_path):
        path = tmp_path / "empty.yaml"
        path.write_text("")
        assert app_config.load_settings(path) == AppSettings()


# ---------------------------------------------------------------------------
# Loading: content and migration
# ---------------------------------------------------------------------------

class TestLoadingContent:
    def test_load_settings_parses_all_sections(self, tmp_path):
        path = tmp_path / "settings.yaml"
        path.write_text(
            """
llm:
  base_url: http://custom:1234
  model: custom-model
tts:
  enabled: true
  base_url: http://tts:1
general:
  show_tool_calls: false
  global_system_prompt: Do not use markdown. Use plain text only.
mcp:
  servers:
    - name: my-server
      url: http://mcp:9000
"""
        )
        settings = app_config.load_settings(path)
        assert settings.llm.base_url == "http://custom:1234"
        assert settings.tts.is_active is True
        assert settings.general.show_tool_calls is False
        assert settings.general.global_system_prompt == "Do not use markdown. Use plain text only."
        assert settings.mcp.servers[0].name == "my-server"

    def test_load_settings_bare_global_system_prompt_key_loads_as_empty(self, tmp_path):
        # The user-visible scenario: someone hand-edits settings.yaml and
        # leaves the key bare ("global_system_prompt:" = YAML null) to clear
        # the feature. The app must start with the prompt off, not crash.
        path = tmp_path / "settings.yaml"
        path.write_text(
            """
general:
  global_system_prompt:
"""
        )
        settings = app_config.load_settings(path)
        assert settings.general.global_system_prompt == ""

    def test_load_settings_avatar_size_read_from_yaml(self, tmp_path):
        path = tmp_path / "settings.yaml"
        path.write_text(
            """
general:
  avatar_size: large
"""
        )
        settings = app_config.load_settings(path)
        assert settings.general.avatar_size == "large"

    def test_load_settings_avatar_size_typo_starts_with_default_and_warns(self, tmp_path, caplog):
        # The user-visible scenario: a hand-edited settings.yaml says
        # "avatar_size: big". The app must start (bubbles at the historical
        # size) with a warning naming the typo — not crash, and not render an
        # unstyled avatar.
        path = tmp_path / "settings.yaml"
        path.write_text(
            """
general:
  avatar_size: big
"""
        )
        with caplog.at_level(logging.WARNING):
            settings = app_config.load_settings(path)
        assert settings.general.avatar_size == "medium"
        assert "invalid general.avatar_size" in caplog.text

    def test_load_chatrooms_parses_rooms(self, tmp_path):
        path = tmp_path / "chatrooms.yaml"
        path.write_text(
            """
chat_rooms:
  - name: TNG
    persona_names: [Alex]
    echo_chamber: true
"""
        )
        cfg = app_config.load_chatrooms(path)
        assert cfg.chat_rooms[0] == ChatRoom(name="TNG", persona_names=["Alex"], echo_chamber=True)

    def test_load_chatrooms_parses_default_echo_chamber(self, tmp_path):
        # The implicit "default" room has no record in chat_rooms; its flag
        # lives in the top-level key.
        path = tmp_path / "chatrooms.yaml"
        path.write_text(
            """
default_echo_chamber: true
chat_rooms:
  - name: TNG
    persona_names: [Alex]
"""
        )
        cfg = app_config.load_chatrooms(path)
        assert cfg.default_echo_chamber is True
        assert [r.name for r in cfg.chat_rooms] == ["TNG"]

    def test_load_chatrooms_bare_default_echo_key_loads_as_false(self, tmp_path):
        # A hand-edited bare key ("default_echo_chamber:" = YAML null) must
        # load as off, not crash — same convention as global_system_prompt.
        path = tmp_path / "chatrooms.yaml"
        path.write_text(
            """
default_echo_chamber:
chat_rooms: []
"""
        )
        cfg = app_config.load_chatrooms(path)
        assert cfg.default_echo_chamber is False

    def test_load_chatrooms_default_echo_absent_is_false(self, tmp_path):
        # Legacy files written before the flag existed must not 500 or flip
        # the default room into echo mode on upgrade.
        path = tmp_path / "chatrooms.yaml"
        path.write_text(
            """
chat_rooms:
  - name: TNG
    persona_names: [Alex]
"""
        )
        cfg = app_config.load_chatrooms(path)
        assert cfg.default_echo_chamber is False


# ---------------------------------------------------------------------------
# room_echo_enabled() — the single source of truth for the flag
# ---------------------------------------------------------------------------

class TestRoomEchoEnabled:
    def test_named_room_true(self):
        cfg = ChatRoomsConfig(chat_rooms=[
            ChatRoom(name="TNG", persona_names=["Alex"], echo_chamber=True)
        ])
        assert app_config.room_echo_enabled(cfg, "TNG") is True

    def test_named_room_false(self):
        cfg = ChatRoomsConfig(chat_rooms=[
            ChatRoom(name="TNG", persona_names=["Alex"], echo_chamber=False)
        ])
        assert app_config.room_echo_enabled(cfg, "TNG") is False

    def test_lookup_is_case_insensitive(self):
        cfg = ChatRoomsConfig(chat_rooms=[
            ChatRoom(name="TNG", persona_names=["Alex"], echo_chamber=True)
        ])
        assert app_config.room_echo_enabled(cfg, "tng") is True
        assert app_config.room_echo_enabled(cfg, "TnG") is True

    def test_default_room_reads_config_flag_when_true(self):
        cfg = ChatRoomsConfig(default_echo_chamber=True)
        assert app_config.room_echo_enabled(cfg, "default") is True

    def test_default_room_reads_config_flag_when_false(self):
        cfg = ChatRoomsConfig(default_echo_chamber=False)
        assert app_config.room_echo_enabled(cfg, "default") is False

    def test_default_room_is_case_insensitive(self):
        cfg = ChatRoomsConfig(default_echo_chamber=True)
        assert app_config.room_echo_enabled(cfg, "Default") is True

    def test_unknown_room_is_off(self):
        # The chat flow may receive any name; a room not in the config is
        # simply off rather than an error.
        cfg = ChatRoomsConfig(chat_rooms=[
            ChatRoom(name="TNG", persona_names=["Alex"], echo_chamber=True)
        ])
        assert app_config.room_echo_enabled(cfg, "NoSuchRoom") is False

    def test_default_flag_does_not_leak_to_named_rooms(self):
        # Enabling echo on "default" must not turn on a room that has its
        # own (false) record — and vice versa.
        cfg = ChatRoomsConfig(
            chat_rooms=[ChatRoom(name="TNG", persona_names=["Alex"], echo_chamber=False)],
            default_echo_chamber=True,
        )
        assert app_config.room_echo_enabled(cfg, "TNG") is False
        assert app_config.room_echo_enabled(cfg, "default") is True

    def test_with_rooms_preserves_default_echo_flag(self):
        # Every mutation endpoint rebuilds the config; with_rooms() is what
        # keeps the default room's flag from being silently dropped.
        cfg = ChatRoomsConfig(
            chat_rooms=[ChatRoom(name="TNG", persona_names=["Alex"])],
            default_echo_chamber=True,
        )
        rebuilt = cfg.with_rooms([ChatRoom(name="Enterprise", persona_names=[])])
        assert rebuilt.default_echo_chamber is True
        assert [r.name for r in rebuilt.chat_rooms] == ["Enterprise"]
        # The original config is untouched (copy, not mutation).
        assert cfg.default_echo_chamber is True
        assert [r.name for r in cfg.chat_rooms] == ["TNG"]


# ---------------------------------------------------------------------------
# Save/load round-trips
# ---------------------------------------------------------------------------

class TestSaveLoadRoundTrip:
    def test_save_settings_round_trip(self, tmp_path):
        path = tmp_path / "settings.yaml"
        settings = make_settings(
            general=GeneralConfig(
                max_persona_replies=3,
                show_tool_calls=False,
                global_system_prompt="No markdown, TTS can't render it.",
            ),
        )
        app_config.save_settings(settings, path)
        assert path.exists()
        reloaded = yaml.safe_load(path.read_text())
        assert reloaded["general"]["max_persona_replies"] == 3
        assert reloaded["general"]["show_tool_calls"] is False
        assert reloaded["general"]["global_system_prompt"] == "No markdown, TTS can't render it."

    def test_save_settings_round_trip_defaults_empty_global_system_prompt(self, tmp_path):
        # The field must land in settings.yaml even when unset (empty
        # string, never omitted): the General settings dialog relies on
        # GET returning a string it can put in the textarea.
        path = tmp_path / "settings.yaml"
        app_config.save_settings(make_settings(), path)

        reloaded = yaml.safe_load(path.read_text())
        assert reloaded["general"]["global_system_prompt"] == ""

    def test_save_settings_round_trip_avatar_size_as_plain_string(self, tmp_path):
        # Literal-backed on the model, plain str on disk: safe_dump must never
        # emit an enum/tag the loader would refuse to read back.
        path = tmp_path / "settings.yaml"
        app_config.save_settings(
            make_settings(general=GeneralConfig(avatar_size="small")), path)

        reloaded = yaml.safe_load(path.read_text())
        assert reloaded["general"]["avatar_size"] == "small"
        assert app_config.load_settings(path).general.avatar_size == "small"

    def test_save_settings_round_trip_avatar_size_defaults_to_medium(self, tmp_path):
        path = tmp_path / "settings.yaml"
        app_config.save_settings(make_settings(), path)

        reloaded = yaml.safe_load(path.read_text())
        assert reloaded["general"]["avatar_size"] == "medium"

    def test_save_chatrooms_round_trip(self, tmp_path):
        path = tmp_path / "chatrooms.yaml"
        cfg = make_chatrooms()
        app_config.save_chatrooms(cfg, path)
        reloaded = app_config.load_chatrooms(path)
        assert [r.name for r in reloaded.chat_rooms] == ["TNG"]

    def test_save_chatrooms_writes_default_echo_flag(self, tmp_path):
        # The key is always serialized (even when false) so the file is an
        # explicit statement of state — matching save_settings() behaviour.
        path = tmp_path / "chatrooms.yaml"
        app_config.save_chatrooms(make_chatrooms(), path)
        reloaded = yaml.safe_load(path.read_text())
        assert reloaded["default_echo_chamber"] is False

    def test_save_chatrooms_round_trip_default_echo_true(self, tmp_path):
        path = tmp_path / "chatrooms.yaml"
        cfg = make_chatrooms()
        cfg.default_echo_chamber = True
        app_config.save_chatrooms(cfg, path)
        reloaded = app_config.load_chatrooms(path)
        assert reloaded.default_echo_chamber is True
        assert [r.name for r in reloaded.chat_rooms] == ["TNG"]


# ---------------------------------------------------------------------------
# Config-file encoding — issue #166 (Windows ANSI codepage)
# ---------------------------------------------------------------------------

# Accented Latin (present in cp1252: a wrong default corrupts it silently),
# CJK + emoji (absent from cp1252: a wrong default raises on read AND write).
UNICODE_TEXT = "Bj\u00f6rk \u4f50\u85e4 \U0001f643"


class TestConfigFileEncoding:
    """settings.yaml / chatrooms.yaml must always be UTF-8 on disk.

    Both files hold user text (persona names, system prompts, room names) and
    are written with allow_unicode=True. Before the yaml_io chokepoint they
    were opened with the interpreter's locale default — UTF-8 on Linux/macOS,
    the ANSI codepage on Windows — which corrupted values or raised. The
    ansi_codepage_io_default fixture reproduces the Windows default here so a
    regression fails on any runner.
    """

    def test_save_settings_with_non_ascii_global_prompt_writes_raw_utf8(self, tmp_path):
        # WHEN a global system prompt with non-ASCII is saved,
        path = tmp_path / "settings.yaml"
        app_config.save_settings(
            make_settings(general=GeneralConfig(global_system_prompt=UNICODE_TEXT)), path)

        # THEN the bytes on disk are raw UTF-8 (never \u escapes, never a
        # codepage translation) and no temp file survives the atomic swap:
        raw = path.read_bytes()
        assert "Björk".encode("utf-8") in raw
        assert "佐藤".encode("utf-8") in raw
        assert b"\\u" not in raw
        assert list(tmp_path.glob("*.tmp")) == []

    def test_save_settings_with_ansi_codepage_default_still_writes_utf8(self, tmp_path, ansi_codepage_io_default):
        # GIVEN a cp1252 interpreter default (a Western Windows install):
        # WHEN the General settings dialog saves an emoji-bearing prompt —
        # pre-fix this raised UnicodeEncodeError *after* open(..., "w") had
        # truncated settings.yaml, so the config was half-gone afterwards —
        path = tmp_path / "settings.yaml"
        app_config.save_settings(
            make_settings(general=GeneralConfig(global_system_prompt=UNICODE_TEXT)), path)

        # THEN the file is intact UTF-8 and reloads verbatim:
        assert app_config.load_settings(path).general.global_system_prompt == UNICODE_TEXT

    def test_load_settings_with_ansi_codepage_default_reads_utf8_file_verbatim(self, tmp_path, ansi_codepage_io_default):
        # GIVEN a UTF-8 settings.yaml as any correct writer produces:
        path = tmp_path / "settings.yaml"
        path.write_text(
            f"general:\n  global_system_prompt: '{UNICODE_TEXT}'\n", encoding="utf-8")

        # WHEN it is loaded on a machine whose default encoding is cp1252,
        # THEN the prompt is not mojibaked into 'BjÃ¶rk' on the way in (the
        # silent half of the bug — the value goes straight to the LLM):
        assert app_config.load_settings(path).general.global_system_prompt == UNICODE_TEXT

    def test_load_settings_with_utf8_file_outside_the_codepage_does_not_crash_startup(self, tmp_path, ansi_codepage_io_default):
        # GIVEN a UTF-8 settings.yaml with characters cp1252 cannot decode:
        path = tmp_path / "settings.yaml"
        path.write_text("general:\n  global_system_prompt: '\u4f50\u85e4'\n", encoding="utf-8")

        # WHEN the startup loader runs (it is called unguarded in the app
        # lifespan, so an exception here means the app never starts):
        loaded = app_config.load_settings(path)

        # THEN startup survives:
        assert loaded.general.global_system_prompt == "\u4f50\u85e4"

    def test_save_chatrooms_with_non_ascii_persona_names_writes_raw_utf8(self, tmp_path):
        # GIVEN a room holding a persona whose name is not ASCII (persona
        # names are free text — only room names are restricted to ASCII):
        path = tmp_path / "chatrooms.yaml"
        rooms = ChatRoomsConfig(
            chat_rooms=[ChatRoom(name="Lounge", persona_names=["Alex", "\u4f50\u85e4"])]
        )

        # WHEN it is saved (the room-create / assign / rename-cascade paths),
        app_config.save_chatrooms(rooms, path)

        # THEN the name is stored raw and reads back identical:
        assert "\u4f50\u85e4".encode("utf-8") in path.read_bytes()
        reloaded = app_config.load_chatrooms(path)
        assert reloaded.chat_rooms[0].persona_names == ["Alex", "\u4f50\u85e4"]

    def test_save_chatrooms_with_ansi_codepage_default_still_writes_utf8(self, tmp_path, ansi_codepage_io_default):
        # GIVEN the cp1252 default, WHEN a CJK-named persona is assigned to a
        # room — pre-fix this was a 500 on every room mutation in a room that
        # contained such a persona —
        path = tmp_path / "chatrooms.yaml"
        rooms = ChatRoomsConfig(chat_rooms=[ChatRoom(name="Lounge", persona_names=["\u4f50\u85e4"])])
        app_config.save_chatrooms(rooms, path)

        # THEN the file is UTF-8 and the name survives the round trip:
        assert app_config.load_chatrooms(path).chat_rooms[0].persona_names == ["\u4f50\u85e4"]

    def test_load_chatrooms_with_ansi_codepage_default_reads_utf8_file_verbatim(self, tmp_path, ansi_codepage_io_default):
        # GIVEN a UTF-8 chatrooms.yaml (written by an earlier run, or by the
        # app on another machine):
        path = tmp_path / "chatrooms.yaml"
        path.write_text(
            "chat_rooms:\n- name: Lounge\n  persona_names:\n  - Bj\u00f6rk\n"
            "  echo_chamber: false\ndefault_echo_chamber: false\n",
            encoding="utf-8",
        )

        # WHEN it is read at startup under a cp1252 default,
        rooms = app_config.load_chatrooms(path)

        # THEN the persona name is intact — it is what the room-membership
        # comparison (and therefore eligibility) is keyed on:
        assert rooms.chat_rooms[0].persona_names == ["Bj\u00f6rk"]

    def test_config_yaml_is_written_utf8_regardless_of_the_reader_locale(self, tmp_path, ansi_codepage_io_default):
        # The point of pinning the encoding: a file saved by this app must be
        # readable identically on a box whose locale disagrees with the
        # writer's. GIVEN a save under a cp1252 default and a read under a
        # UTF-8 default (the same interpreter, fixture torn down in between):
        path = tmp_path / "chatrooms.yaml"
        app_config.save_chatrooms(
            ChatRoomsConfig(chat_rooms=[ChatRoom(name="Kitchen", persona_names=["café"])]), path)

        # WHEN the same bytes are read back with no fixture active,
        rooms = app_config.load_chatrooms(path)

        # THEN they match, and the on-disk form is UTF-8, not an escape soup:
        assert rooms.chat_rooms[0].persona_names == ["caf\u00e9"]
        assert "caf\u00e9".encode("utf-8") in path.read_bytes()


# ---------------------------------------------------------------------------
# Cache semantics
# ---------------------------------------------------------------------------

class TestCaching:
    def test_get_settings_returns_cache_without_reloading(self, tmp_path, monkeypatch):
        path = tmp_path / "settings.yaml"
        settings = make_settings()
        monkeypatch.setattr(app_config, "_settings_cache", settings)
        # Mutate the file after caching: get_settings must not see it.
        path.write_text("llm:\n  base_url: http://changed:1\n")
        assert app_config.get_settings() is settings

    def test_get_personas_returns_cache_without_reloading(self, tmp_path, monkeypatch):
        cfg = make_personas()
        monkeypatch.setattr(app_config, "_personas_cache", cfg)
        assert app_config.get_personas() is cfg

    def test_reload_all_replaces_caches(self, tmp_path, monkeypatch):
        # Point the module's project root at tmp so reload_all reads tmp files.
        monkeypatch.setattr(app_config, "_PROJECT_ROOT", tmp_path)
        (tmp_path / "settings.yaml").write_text("llm:\n  base_url: http://reloaded:1\n")
        (tmp_path / "personas.yaml").write_text(
            "personas:\n  - name: Fresh\n    system_prompt: p\n"
        )
        (tmp_path / "chatrooms.yaml").write_text(
            "chat_rooms:\n  - name: NewRoom\n"
        )
        app_config.reload_all()
        assert app_config.get_settings().llm.base_url == "http://reloaded:1"
        assert [p.name for p in app_config.get_personas().personas] == ["Fresh"]
        assert [r.name for r in app_config.get_chatrooms().chat_rooms] == ["NewRoom"]


# ---------------------------------------------------------------------------
# Architecture guard: the persona axis never learns about the engine
# ---------------------------------------------------------------------------

_CONFIG_SOURCE = Path(__file__).resolve().parent.parent / "app" / "config.py"


def test_persona_model_never_reaches_for_the_tts_capabilities_document():
    """`Persona` must stay engine-agnostic — a structural, not behavioural, fence.

    Persona objects are scanned off disk at startup and served by *synchronous*
    handlers; the capabilities document is a per-engine, lazily cached network
    artifact. Teaching Persona.tts_capable to consult the connected engine —
    the "obvious" way to satisfy issue #164 — would make the persona list's
    capability flag depend on cache state (it would flicker after every settings
    save, and go stale on every engine switch), make GET /api/personas depend on
    a TTS server being up, and put a network-shaped dependency inside a data
    model. The engine's requirement is enforced where the document already is:
    app/services/tts_client.py + app/routers/tts.py.
    """
    tree = ast.parse(_CONFIG_SOURCE.read_text(encoding="utf-8"))

    def _imported_names(node) -> list:
        """Every module name an import node can bind (`from a.b import c` too)."""
        if isinstance(node, ast.ImportFrom):
            return [node.module or ""] + [alias.name for alias in node.names]
        if isinstance(node, ast.Import):
            return [alias.name for alias in node.names]
        return []

    offenders = [
        name
        for node in ast.walk(tree)
        for name in _imported_names(node)
        if "tts_client" in name
    ]
    assert not offenders, (
        f"app/config.py must not import app.services.tts_client (found {offenders}): "
        "a persona's capability is a fact about its files, while engine "
        "requirements belong at the synthesis boundary "
        "(see tts_client.doc_requires_reference_text)"
    )

    properties = [
        node for node in ast.walk(tree)
        if isinstance(node, ast.FunctionDef) and node.name == "tts_capable"
    ]
    assert properties, "Persona.tts_capable disappeared; update this guard on purpose"

    forbidden = {"get_settings", "get_personas", "get_capabilities", "cached_capabilities"}
    for prop in properties:
        read_names = {n.id for n in ast.walk(prop) if isinstance(n, ast.Name)}
        called = {n.func.id for n in ast.walk(prop)
                  if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
        assert not (read_names | called) & forbidden, (
            f"Persona.tts_capable at line {prop.lineno} reads live settings/engine "
            "state; that turns the persona list into a function of whichever TTS "
            "server happens to be configured"
        )
