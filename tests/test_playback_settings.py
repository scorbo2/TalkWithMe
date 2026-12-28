"""Tests for the playback transport settings (docs/spec-play-playback-comprehensive.md, R5/R6).

Backend half of the Chunk-1 plumbing:

  1. Defaults — PlaybackConfig, PlaybackSettingsRequest and the
     GET /api/settings payload all say "off" unless someone turns it on,
     so the pre-feature single-item replay semantics stay byte for byte.
  2. Persistence round-trip through the EXISTING settings mechanism
     (PUT /api/settings -> settings.yaml -> GET /api/settings).
  3. The section-level partial-update contract: an ABSENT playback
     section in a PUT keeps the current values (the Servers dialog and
     any older client can never wipe the setting), while a SENT section
     is a full replacement of its two keys.
  4. settings.yaml load/save carries the section (load_settings reads a
     hand-edited file; save_settings writes every field).

The frontend half lives in tests/test_playback_state.js.

Run with:  python3 -m pytest tests/test_playback_settings.py
"""

import app.config as app_config
from app.config import PlaybackConfig
from app.models import PlaybackSettingsRequest
from tests.factories import make_settings
from tests.test_routers_settings import base_update


# ---------------------------------------------------------------------------
# The setting: defaults, payload shape
# ---------------------------------------------------------------------------

class TestPlaybackSettingDefaults:
    def test_defaults_are_false_everywhere(self):
        # Config model, request model: one default, false — "off by
        # default" keeps the pre-feature behaviour (spec R5/R6).
        assert PlaybackConfig().restart_full_sequence is False
        assert PlaybackConfig().resume_from_selection is False
        assert PlaybackSettingsRequest().restart_full_sequence is False
        assert PlaybackSettingsRequest().resume_from_selection is False

    def test_app_settings_defaults_carry_a_playback_section(self):
        # AppSettings() with no file on disk still answers a usable
        # playback section (the default factory, not None).
        cfg = app_config.AppSettings()
        assert cfg.playback.restart_full_sequence is False
        assert cfg.playback.resume_from_selection is False

    def test_get_settings_payload_always_carries_both_keys(self, client):
        # The UI-facing payload shape: both keys are present even at the
        # default, so the frontend never has to guess between "absent"
        # and "false" (app.js applies them with === true).
        resp = client.get("/api/settings")
        assert resp.status_code == 200
        playback = resp.json()["playback"]
        assert playback["restart_full_sequence"] is False
        assert playback["resume_from_selection"] is False


# ---------------------------------------------------------------------------
# Persistence + the section-level partial-update contract
# ---------------------------------------------------------------------------

class TestPlaybackSettingPersistence:
    def test_round_trip_through_settings_yaml(self, client, tmp_path):
        # PUT /api/settings, the settings.yaml file, and GET /api/settings:
        # the existing mechanism carries both keys.
        update = base_update()
        update["playback"] = {"restart_full_sequence": True,
                              "resume_from_selection": True}

        resp = client.put("/api/settings", json=update)
        assert resp.status_code == 200
        assert resp.json()["playback"] == {
            "restart_full_sequence": True, "resume_from_selection": True,
        }

        # The file on disk carries it (the conftest autouse fixture points
        # app_config._PROJECT_ROOT at this test's tmp_path).
        yaml_path = tmp_path / "settings.yaml"
        assert yaml_path.exists()
        text = yaml_path.read_text(encoding="utf-8")
        assert "restart_full_sequence: true" in text
        assert "resume_from_selection: true" in text

        # And a fresh GET reports the saved state.
        again = client.get("/api/settings")
        assert again.json()["playback"]["restart_full_sequence"] is True
        assert again.json()["playback"]["resume_from_selection"] is True

    def test_absent_section_keeps_current_values(self, client):
        # Section-level partial update (the contract documented on
        # SettingsUpdateRequest.playback): base_update() carries NO
        # playback section, exactly like the Servers dialog's PUT — the
        # saved values must survive it.
        update = base_update()
        update["playback"] = {"restart_full_sequence": True,
                              "resume_from_selection": False}
        assert client.put("/api/settings", json=update).status_code == 200

        omitted = base_update()  # no playback key at all
        resp = client.put("/api/settings", json=omitted)
        assert resp.status_code == 200
        assert resp.json()["playback"]["restart_full_sequence"] is True
        assert resp.json()["playback"]["resume_from_selection"] is False

    def test_sent_section_is_a_full_replacement(self, client):
        # When the section IS sent, omitted FIELDS fall back to the
        # request-model default (false): an older General client that
        # only knows one of the two checkboxes cannot silently enable
        # the other.
        update = base_update()
        update["playback"] = {"restart_full_sequence": True,
                              "resume_from_selection": True}
        assert client.put("/api/settings", json=update).status_code == 200

        partial = base_update()
        partial["playback"] = {"resume_from_selection": True}  # restart omitted
        resp = client.put("/api/settings", json=partial)
        assert resp.status_code == 200
        assert resp.json()["playback"]["restart_full_sequence"] is False
        assert resp.json()["playback"]["resume_from_selection"] is True

    def test_unchecking_persists_as_false(self, client):
        # The General dialog always sends the section, so unchecking a
        # box must actually clear it on disk (the reason the frontend
        # sends playback explicitly instead of relying on the spread).
        update = base_update()
        update["playback"] = {"restart_full_sequence": True,
                              "resume_from_selection": True}
        assert client.put("/api/settings", json=update).status_code == 200

        update["playback"] = {"restart_full_sequence": False,
                              "resume_from_selection": False}
        resp = client.put("/api/settings", json=update)
        assert resp.json()["playback"] == {
            "restart_full_sequence": False, "resume_from_selection": False,
        }


# ---------------------------------------------------------------------------
# settings.yaml load/save carry the section
# ---------------------------------------------------------------------------

class TestPlaybackSettingsYamlIO:
    def test_load_settings_reads_a_hand_edited_playback_section(self, tmp_path, monkeypatch):
        # A settings.yaml written by hand (or by an older save) with the
        # playback section loads into PlaybackConfig.
        yaml_path = tmp_path / "settings.yaml"
        yaml_path.write_text(
            "playback:\n  restart_full_sequence: true\n", encoding="utf-8")
        cfg = app_config.load_settings(path=yaml_path)
        assert cfg.playback.restart_full_sequence is True
        assert cfg.playback.resume_from_selection is False

    def test_load_settings_tolerates_a_missing_playback_section(self, tmp_path):
        # No playback: block at all -> defaults, no crash (the file may
        # predate the feature).
        yaml_path = tmp_path / "settings.yaml"
        yaml_path.write_text("llm:\n  model: test\n", encoding="utf-8")
        cfg = app_config.load_settings(path=yaml_path)
        assert cfg.playback.restart_full_sequence is False
        assert cfg.playback.resume_from_selection is False

    def test_save_settings_writes_the_playback_section(self, tmp_path):
        cfg = make_settings()
        cfg.playback = PlaybackConfig(restart_full_sequence=True)
        app_config.save_settings(cfg, path=tmp_path / "settings.yaml")
        text = (tmp_path / "settings.yaml").read_text(encoding="utf-8")
        assert "playback:" in text
        assert "restart_full_sequence: true" in text

    def test_missing_file_still_defaults(self, tmp_path):
        # The documented fallback: a missing settings.yaml answers
        # defaults — including a usable playback section.
        cfg = app_config.load_settings(path=tmp_path / "nope.yaml")
        assert cfg.playback.resume_from_selection is False