"""Tests for cancel-TTS-on-stop (docs/feature_cancel_tts_on_stop.md).

Backend half of the feature:

  1. The setting's defaults — TTSConfig, TTSSettingsRequest and the
     GET /api/settings payload all say "off" unless someone turns it on.
  2. Persistence round-trip through the EXISTING settings mechanism
     (PUT /api/settings -> settings.yaml -> GET /api/settings), including
     the full-replacement contract for the tts section.
  3. The /api/tts disconnect cancellation (spec §7): FastAPI does not
     cancel the endpoint coroutine on client disconnect, so the handler
     watches the synthesis task and cancels it when the connection drops.

The frontend half lives in tests/test_tts_cancel_on_stop.js; the
stop-button mute semantics themselves stay pinned by
tests/test_stop_button.js (setting off = old behaviour).

Run with:  python3 -m pytest tests/test_tts_cancel_on_stop.py
"""

import asyncio
import json

import pytest

import app.config as app_config
import app.routers.tts as tts_router
from app.config import PersonasConfig, TTSConfig
from app.models import TTSRequest, TTSSettingsRequest
from app.services.tts_client import SynthesisResult
from tests.factories import make_settings, make_synthesis_audio
from tests.test_routers_settings import base_update
from tests.test_routers_tts_stt import (
    _active_tts_settings,
    _persona_cache,
    _persona_with_reference_files,
)


# ---------------------------------------------------------------------------
# A scripted stand-in for fastapi.Request: is_disconnected() follows a poll
# counter, so a test can say "the client was already gone" (disconnects_at=0)
# or "the client dropped after the first poll" (disconnects_at=1, which is
# what a mid-synthesis abort looks like: the pre-check passes, the watch
# catches the drop on its first iteration).
# ---------------------------------------------------------------------------

class _ScriptedRequest:
    def __init__(self, disconnects_at=None):
        self._polls = 0
        self._disconnects_at = disconnects_at

    async def is_disconnected(self):
        self._polls += 1
        if self._disconnects_at is None:
            return False
        return self._polls > self._disconnects_at


# ---------------------------------------------------------------------------
# The setting: defaults, payload shape, persistence
# ---------------------------------------------------------------------------

class TestCancelOnStopSetting:
    def test_defaults_are_false_everywhere(self):
        # Config dataclass, request model, response model: one default,
        # false — the Captain's "off by default" (spec item 1).
        assert TTSConfig().cancel_generation_on_stop is False
        assert TTSSettingsRequest(timeout=60.0).cancel_generation_on_stop is False

    def test_get_settings_payload_always_carries_the_flag(self, client):
        # The UI-facing payload shape: the key is present even at the
        # default, so the frontend never has to guess between "absent"
        # and "false" (app.js applies it with === true).
        resp = client.get("/api/settings")
        assert resp.status_code == 200
        tts = resp.json()["tts"]
        assert "cancel_generation_on_stop" in tts
        assert tts["cancel_generation_on_stop"] is False

    def test_persistence_round_trip_through_settings_yaml(self, client, tmp_path):
        # Spec item 2: the setting persists through the EXISTING mechanism —
        # PUT /api/settings, the settings.yaml file, and GET /api/settings.
        update = base_update()
        update["tts"]["cancel_generation_on_stop"] = True

        resp = client.put("/api/settings", json=update)
        assert resp.status_code == 200
        assert resp.json()["tts"]["cancel_generation_on_stop"] is True

        # The file on disk carries it (the conftest autouse fixture points
        # app_config._PROJECT_ROOT at this test's tmp_path).
        yaml_path = tmp_path / "settings.yaml"
        assert yaml_path.exists()
        assert "cancel_generation_on_stop: true" in yaml_path.read_text(encoding="utf-8")

        # And a fresh GET reports the saved state.
        again = client.get("/api/settings")
        assert again.json()["tts"]["cancel_generation_on_stop"] is True

    def test_omitting_the_field_resets_it_to_false(self, client):
        # The tts section is a FULL replacement (documented contract in
        # app/routers/settings.py): a PUT from a client that never heard of
        # the field saves false, exactly like every other tts field.
        update = base_update()
        update["tts"]["cancel_generation_on_stop"] = True
        assert client.put("/api/settings", json=update).status_code == 200

        omitted = base_update()  # no cancel_generation_on_stop key at all
        resp = client.put("/api/settings", json=omitted)
        assert resp.status_code == 200
        assert resp.json()["tts"]["cancel_generation_on_stop"] is False


# ---------------------------------------------------------------------------
# /api/tts disconnect cancellation (spec §7)
# ---------------------------------------------------------------------------

def _prepared_handler(monkeypatch, tmp_path, synth):
    """Persona + active-TTS caches and a stubbed synthesize, wired for a
    direct tts_proxy() call. Mirrors TestTTSProxy's setup in
    tests/test_routers_tts_stt.py (same fixture helpers, same monkeypatch
    site — the handler resolves `synthesize` from its own module globals)."""
    _persona_cache(monkeypatch, PersonasConfig(
        personas=[_persona_with_reference_files(tmp_path)]))
    _active_tts_settings(monkeypatch)
    monkeypatch.setattr(tts_router, "synthesize", synth)


class TestTTSDisconnectCancellation:
    def test_client_gone_before_synthesis_never_reaches_the_engine(
        self, monkeypatch, tmp_path
    ):
        # Spec §7: an aborted fetch must not buy the engine a full
        # synthesis. The pre-check answers 499 (for logs/proxies — the
        # aborted client reads nothing) and synthesize() is never called.
        calls = []

        async def synth(**kwargs):
            calls.append(kwargs)
            return make_synthesis_audio()

        _prepared_handler(monkeypatch, tmp_path, synth)

        resp = asyncio.run(tts_router.tts_proxy(
            TTSRequest(text="hi", persona_name="Luna"),
            _ScriptedRequest(disconnects_at=0),
        ))

        assert resp.status_code == 499
        assert calls == [], "synthesis must not start for a disconnected client"
        # The failure-body contract holds for the new exits too: the
        # refusal key is present (null — a disconnect says nothing about
        # a voice), so the client's "no refusal key = not this router"
        # rule stays intact (the AST guard in test_routers_tts_stt.py
        # counts these exits).
        body = json.loads(resp.body)
        assert body["refusal"] is None
        assert "disconnect" in body["detail"].lower()

    def test_disconnect_mid_synthesis_cancels_the_engine_work(
        self, monkeypatch, tmp_path
    ):
        # The watch: synthesis is under way when the client drops; the
        # handler cancels the task (the engine call unwinds — asserted
        # via the stub's own CancelledError catch) and answers 499.
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def slow_synth(**kwargs):
            started.set()
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                cancelled.set()
                raise

        _prepared_handler(monkeypatch, tmp_path, slow_synth)

        async def run():
            return await tts_router.tts_proxy(
                TTSRequest(text="hi", persona_name="Luna"),
                # Pre-check passes (poll 1), the watch catches the drop
                # on its first iteration (poll 2).
                _ScriptedRequest(disconnects_at=1),
            )

        resp = asyncio.run(run())

        assert resp.status_code == 499
        assert started.is_set(), "synthesis must actually have started"
        assert cancelled.is_set(), "the synthesis task must be cancelled, not awaited out"

    def test_connected_client_still_gets_its_audio(self, monkeypatch, tmp_path):
        # Regression guard for the happy path: the disconnect watch must
        # not disturb a normal request — the audio body comes back
        # verbatim, exactly as the inline await returned it. On success
        # the handler returns result.audio (a plain dict FastAPI
        # serializes), so a direct call gets the dict, not a Response.
        async def synth(**kwargs):
            return make_synthesis_audio()

        _prepared_handler(monkeypatch, tmp_path, synth)

        audio = asyncio.run(tts_router.tts_proxy(
            TTSRequest(text="hi", persona_name="Luna"),
            _ScriptedRequest(),  # never disconnects
        ))

        assert audio == {"audio_base64": "QUJD", "sample_rate": 24000}

    def test_synthesis_exception_still_propagates(self, monkeypatch, tmp_path):
        # The task wrapper must not swallow a synthesis failure: an
        # exception inside synthesize() propagates out of the handler
        # exactly as the old inline await did.
        async def synth(**kwargs):
            raise RuntimeError("engine exploded")

        _prepared_handler(monkeypatch, tmp_path, synth)

        with pytest.raises(RuntimeError, match="engine exploded"):
            asyncio.run(tts_router.tts_proxy(
                TTSRequest(text="hi", persona_name="Luna"),
                _ScriptedRequest(),
            ))