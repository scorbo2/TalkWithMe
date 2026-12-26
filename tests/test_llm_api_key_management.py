"""API tests for the UI-managed LLM API key endpoints
(GET/PUT/DELETE /api/settings/llm-api-key) and their integration with
the outgoing-request path (app/services/llm.py).

Covers acceptance A2–A6 of docs/feature_api_key.md (UI-managed key):
set -> Bearer header used on the NEXT request without restart; clear ->
no header; the key is never returned by any endpoint and never logged;
settings.yaml is byte-unchanged by key operations; precedence rule
(env var wins, file second); file persistence across a restart.

The conftest autouse fixture points llm_auth._PROJECT_ROOT and
app_config._PROJECT_ROOT at the per-test tmp_path and clears
TALKWITHME_LLM_API_KEY, so every write lands in throwaway state.
"""

import asyncio
import hashlib
import logging

import pytest

import app.services.llm as llm_module
import app.services.llm_auth as llm_auth
from tests.test_routers_settings import base_update

KEY_URL = "/api/settings/llm-api-key"


def _client_headers() -> dict:
    """The headers llm.py would attach to the next outgoing LLM call.

    Goes through the real _llm_client() factory — the same code path a
    chat request takes — so 'set via UI -> header used' is tested
    end-to-end, not by re-asserting the service's own bookkeeping.
    """
    async def grab():
        client = llm_module._llm_client(timeout=1.0)
        try:
            return dict(client.headers)
        finally:
            await client.aclose()
    return asyncio.run(grab())


def _sha256(path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class TestLlmApiKeyStatus:
    """GET /api/settings/llm-api-key: status only, never the value."""

    def test_status_noKey_configuredFalse(self, client):
        body = client.get(KEY_URL).json()
        assert body == {"configured": False, "source": None}

    def test_status_fileKey_configuredTrueSourceFile(self, client, tmp_path):
        llm_auth.set_llm_api_key("sk-status-file")
        body = client.get(KEY_URL).json()
        assert body == {"configured": True, "source": "file"}

    def test_status_envKey_sourceEnv(self, client, monkeypatch):
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-status-env")
        llm_auth.invalidate_llm_api_key()
        body = client.get(KEY_URL).json()
        assert body == {"configured": True, "source": "env"}

    def test_status_never_contains_the_key_value(self, client, tmp_path):
        sentinel = "sk-" "SENTINEL"
        llm_auth.set_llm_api_key(sentinel)
        for url in (KEY_URL, "/api/settings"):
            body = client.get(url).text
            assert sentinel not in body


class TestLlmApiKeySet:
    """PUT /api/settings/llm-api-key: store, validate, take effect."""

    def test_set_stores_file_and_status_reports_file(self, client, tmp_path):
        resp = client.put(KEY_URL, json={"api_key": "sk-" "ui-set"})
        assert resp.status_code == 200
        assert resp.json() == {"configured": True, "source": "file"}
        assert (tmp_path / llm_auth.KEY_FILENAME).is_file()
        # The stored key round-trips through the lazy loader:
        assert llm_auth.get_llm_api_key() == "sk-ui-set"

    def test_set_takes_effect_on_next_request_no_restart(self, client):
        # GIVEN no key before the UI stores one:
        assert "authorization" not in _client_headers()
        # WHEN a key is stored through the API,
        assert client.put(KEY_URL, json={"api_key": "sk-" "ui-set"}).status_code == 200
        # THEN the very next outgoing LLM call carries it (A4):
        assert _client_headers()["authorization"] == "Bearer sk-ui-set"

    @pytest.mark.parametrize("blank", ["", "   ", "\t\n"])
    def test_set_blank_key_rejected_422(self, client, tmp_path, blank):
        resp = client.put(KEY_URL, json={"api_key": blank})
        assert resp.status_code == 422
        # Nothing was stored:
        assert not (tmp_path / llm_auth.KEY_FILENAME).exists()

    def test_set_missing_field_rejected_422(self, client):
        assert client.put(KEY_URL, json={}).status_code == 422

    def test_set_over_long_key_rejected_422(self, client, tmp_path):
        # Cherry-picked from Track A: a sane upper bound on the key length
        # keeps a runaway paste from wedging the settings save.
        resp = client.put(KEY_URL, json={"api_key": "sk-" + "x" * 600})
        assert resp.status_code == 422
        assert not (tmp_path / llm_auth.KEY_FILENAME).exists()

    def test_set_overwrites_previous_key(self, client):
        client.put(KEY_URL, json={"api_key": "sk-" "first"})
        client.put(KEY_URL, json={"api_key": "sk-" "second"})
        assert llm_auth.get_llm_api_key() == "sk-second"
        assert _client_headers()["authorization"] == "Bearer sk-second"

    def test_set_never_logged(self, client, caplog):
        sentinel = "sk-" "SENTINEL"
        with caplog.at_level(logging.INFO):
            client.put(KEY_URL, json={"api_key": sentinel})
        assert sentinel not in caplog.text


class TestLlmApiKeyClear:
    """DELETE /api/settings/llm-api-key: remove, take effect."""

    def test_clear_removes_file_and_stops_header(self, client, tmp_path):
        client.put(KEY_URL, json={"api_key": "sk-" "clear-me"})
        assert "authorization" in _client_headers()

        resp = client.delete(KEY_URL)
        assert resp.status_code == 200
        assert resp.json() == {"configured": False, "source": None}
        assert not (tmp_path / llm_auth.KEY_FILENAME).exists()
        # The next request runs keyless (A4):
        assert "authorization" not in _client_headers()

    def test_clear_without_key_is_a_safe_noop(self, client):
        resp = client.delete(KEY_URL)
        assert resp.status_code == 200
        assert resp.json() == {"configured": False, "source": None}

    def test_clear_never_logged(self, client, caplog):
        sentinel = "sk-" "SENTINEL"
        client.put(KEY_URL, json={"api_key": sentinel})
        caplog.clear()
        with caplog.at_level(logging.INFO):
            client.delete(KEY_URL)
        assert sentinel not in caplog.text


class TestLlmApiKeyPrecedence:
    """A6: env var (non-blank) wins over the UI-stored file key;
    with the env var unset, the UI key is what goes out."""

    def test_env_var_unset_ui_key_is_used(self, client, monkeypatch):
        # The acceptance floor, end to end through the request path:
        monkeypatch.delenv(llm_auth.ENV_VAR_NAME, raising=False)
        client.put(KEY_URL, json={"api_key": "sk-" "from-ui"})
        assert _client_headers()["authorization"] == "Bearer sk-from-ui"

    def test_env_var_wins_over_file_key(self, client, monkeypatch):
        llm_auth.set_llm_api_key("sk-from-file")
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-from-env")
        llm_auth.invalidate_llm_api_key()
        assert llm_auth.get_llm_api_key() == "sk-from-env"
        assert _client_headers()["authorization"] == "Bearer sk-from-env"
        assert client.get(KEY_URL).json()["source"] == "env"

    def test_set_while_env_var_set_still_reports_env(self, client, monkeypatch):
        # GIVEN the deployment env var owns the key:
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-from-env")
        llm_auth.invalidate_llm_api_key()
        # WHEN the UI stores a (masked) file key,
        body = client.put(KEY_URL, json={"api_key": "sk-" "ui-while-env"}).json()
        # THEN the file was stored BUT the env var keeps precedence —
        # the UI must not claim it can manage this key:
        assert body == {"configured": True, "source": "env"}
        assert llm_auth.get_llm_api_key() == "sk-from-env"

    def test_clear_cannot_remove_env_key(self, client, monkeypatch):
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-from-env")
        llm_auth.invalidate_llm_api_key()
        body = client.delete(KEY_URL).json()
        assert body == {"configured": True, "source": "env"}


class TestLlmApiKeyPersistence:
    """A2/A3: the key survives a page reload AND an app restart —
    it lives in the gitignored llm_api_key file, not in memory or yaml."""

    def test_key_survives_restart_simulated_by_cache_reset(self, client, tmp_path):
        # GIVEN a key stored through the UI:
        client.put(KEY_URL, json={"api_key": "sk-" "restart"})
        # WHEN the process forgets everything it knew (a restart re-resolves
        # from disk only),
        llm_auth.invalidate_llm_api_key()
        # THEN the key comes back from the file:
        assert llm_auth.get_llm_api_key() == "sk-restart"
        assert _client_headers()["authorization"] == "Bearer sk-restart"

    def test_key_operations_never_touch_settings_yaml(self, client, tmp_path):
        # GIVEN a settings.yaml created by a normal settings save:
        yaml_path = tmp_path / "settings.yaml"
        assert client.put("/api/settings", json=base_update()).status_code == 200
        before = _sha256(yaml_path)
        # WHEN keys are set, changed, and cleared through the UI,
        client.put(KEY_URL, json={"api_key": "sk-" "a"})
        client.put(KEY_URL, json={"api_key": "sk-" "b"})
        client.delete(KEY_URL)
        # THEN settings.yaml is byte-unchanged (A3):
        assert _sha256(yaml_path) == before

    def test_key_operations_do_not_create_settings_yaml(self, client, tmp_path):
        # GIVEN no settings.yaml at all (fresh install, keyless local LLM):
        yaml_path = tmp_path / "settings.yaml"
        assert not yaml_path.exists()
        # WHEN a key is stored and cleared,
        client.put(KEY_URL, json={"api_key": "sk-" "ephemeral"})
        client.delete(KEY_URL)
        # THEN settings.yaml was never created — the key lives only in
        # the gitignored llm_api_key file:
        assert not yaml_path.exists()

    def test_settings_api_still_leaks_nothing_after_ui_key_set(self, client, tmp_path):
        sentinel = "sk-" "SENTINEL"
        client.put(KEY_URL, json={"api_key": sentinel})
        # The settings round-trip must stay key-free even now that a key
        # is stored (A5 — the old TestApiKeyIsolation only covered the
        # env-var source):
        body = client.get("/api/settings").text
        assert sentinel not in body
        yaml_text = (tmp_path / "settings.yaml").read_text(encoding="utf-8") \
            if (tmp_path / "settings.yaml").exists() else ""
        assert sentinel not in yaml_text