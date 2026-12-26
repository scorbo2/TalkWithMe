"""Tests for app/services/llm_auth.py — LLM API key resolution
(docs/feature_api_key.md).

Coverage: env-var/file sources and their priority, the file format, and
the "never logged" invariant. The "never in the settings API / settings.yaml"
invariant lives in test_routers_settings.py.

The autouse fixture in conftest.py points llm_auth._PROJECT_ROOT at the
per-test tmp_path and clears TALKWITHME_LLM_API_KEY, so no test ever
reads the real key file or the developer's environment.
"""

import logging
import os

import pytest

import app.services.llm_auth as llm_auth


def write_key_file(tmp_path, content: str):
    """Write the key file into the (tmp) project root and reset the cache."""
    (tmp_path / llm_auth.KEY_FILENAME).write_text(content, encoding="utf-8")
    llm_auth.invalidate_llm_api_key()


class TestLoadLlmApiKey:
    """load_llm_api_key(): source selection and priority."""

    def test_load_llm_api_key_noSources_returnsNone(self, monkeypatch):
        # GIVEN no env var and no key file (the fixture defaults),
        monkeypatch.delenv(llm_auth.ENV_VAR_NAME, raising=False)
        llm_auth.invalidate_llm_api_key()

        # WHEN the key is resolved,
        # THEN no key is used (a local LLM needs none):
        assert llm_auth.load_llm_api_key() is None

    def test_load_llm_api_key_envVarOnly_returnsEnvValue(self, monkeypatch):
        # GIVEN a key in the environment:
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-abc-123")
        llm_auth.invalidate_llm_api_key()

        # WHEN the key is resolved,
        # THEN the env var value is used:
        assert llm_auth.load_llm_api_key() == "sk-abc-123"

    def test_load_llm_api_key_envVarWithPadding_stripsPadding(self, monkeypatch):
        # GIVEN a padded env var (a common export typo):
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "  sk-padded  ")
        llm_auth.invalidate_llm_api_key()

        # WHEN the key is resolved,
        # THEN the padding is stripped, the key itself untouched:
        assert llm_auth.load_llm_api_key() == "sk-padded"

    def test_load_llm_api_key_blankEnvVar_fallsThroughToFile(self, monkeypatch, tmp_path):
        # GIVEN a blank env var (present but meaningless) AND a key file:
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "   ")
        write_key_file(tmp_path, "llm_api_key = sk-from-file\n")

        # WHEN the key is resolved,
        # THEN the blank var is treated as unset and the file wins:
        assert llm_auth.load_llm_api_key() == "sk-from-file"

    def test_load_llm_api_key_envVarBeatsFile_returnsEnvValue(self, monkeypatch, tmp_path):
        # GIVEN BOTH sources set (the doc's priority rule),
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-from-env")
        write_key_file(tmp_path, "llm_api_key = sk-from-file\n")

        # WHEN the key is resolved,
        # THEN the env var wins:
        assert llm_auth.load_llm_api_key() == "sk-from-env"

    def test_load_llm_api_key_fileOnly_returnsFileValue(self, tmp_path):
        # GIVEN only a key file (comments and blank lines around the key):
        write_key_file(
            tmp_path,
            "# If your LLM requires an API key to connect,\n"
            "# rename this file to llm_api_key and fill\n"
            "# in the value below.\n"
            "\n"
            "   llm_api_key =    sk-from-file   \n",
        )

        # WHEN the key is resolved,
        # THEN the file value is used, with surrounding whitespace stripped:
        assert llm_auth.load_llm_api_key() == "sk-from-file"

    def test_load_llm_api_key_fileWithDuplicateKeyLines_firstWins(self, tmp_path):
        # GIVEN two key lines (ambiguous by definition; first wins):
        write_key_file(
            tmp_path,
            "llm_api_key = sk-first\nllm_api_key = sk-second\n",
        )

        # WHEN the key is resolved,
        # THEN the first line is used:
        assert llm_auth.load_llm_api_key() == "sk-first"

    def test_load_llm_api_key_fileWithoutKeyLine_returnsNoneAndWarns(self, tmp_path, caplog):
        # GIVEN a key file with comments only,
        write_key_file(tmp_path, "# nothing useful here\n# still nothing\n")

        # WHEN the key is resolved,
        with caplog.at_level(logging.WARNING):
            result = llm_auth.load_llm_api_key()

        # THEN no key is used AND a warning explains why:
        assert result is None
        assert "no LLM API key will be used" in caplog.text

    def test_load_llm_api_key_fileWithBareKeyLine_returnsNoneAndWarns(self, tmp_path, caplog):
        # GIVEN a bare key on a line of its own (NOT the documented
        # 'llm_api_key = <value>' format),
        write_key_file(tmp_path, "sk-just-the-key\n")

        # WHEN the key is resolved,
        with caplog.at_level(logging.WARNING):
            result = llm_auth.load_llm_api_key()

        # THEN it is NOT guessed: no key, and a warning is logged:
        assert result is None
        assert "no LLM API key will be used" in caplog.text

    def test_load_llm_api_key_fileValueWithEqualsKeepsRestVerbatim(self, tmp_path):
        # GIVEN a key containing '=' (unusual, but possible in tokens):
        write_key_file(tmp_path, "llm_api_key = sk-abc=def=ghi\n")

        # WHEN the key is resolved,
        # THEN everything after the FIRST '=' is the value:
        assert llm_auth.load_llm_api_key() == "sk-abc=def=ghi"

    def test_load_llm_api_key_fileBlankValue_returnsNone(self, tmp_path):
        # GIVEN a key line whose value is blank:
        write_key_file(tmp_path, "llm_api_key =   \n")

        # WHEN the key is resolved,
        # THEN it is treated as unset:
        assert llm_auth.load_llm_api_key() is None

    def test_load_llm_api_key_fileUnreadable_returnsNoneAndWarns(self, tmp_path, monkeypatch, caplog):
        # GIVEN a key file that raises on read,
        write_key_file(tmp_path, "llm_api_key = sk-should-not-matter\n")

        def boom(self, *args, **kwargs):
            raise OSError("permission denied")

        monkeypatch.setattr(type(llm_auth._PROJECT_ROOT), "read_text", boom)

        # WHEN the key is resolved,
        with caplog.at_level(logging.WARNING):
            result = llm_auth.load_llm_api_key()

        # THEN startup survives: no key, loud warning:
        assert result is None
        assert "Could not read" in caplog.text

    def test_load_llm_api_key_projectRootIsDirectory_namedLlmApiKey_returnsNone(self, tmp_path):
        # GIVEN a DIRECTORY named llm_api_key (a user typo, e.g. a failed
        # rename),
        (tmp_path / llm_auth.KEY_FILENAME).mkdir()
        llm_auth.invalidate_llm_api_key()

        # WHEN the key is resolved,
        # THEN it is not a file: no key, no crash:
        assert llm_auth.load_llm_api_key() is None

    def test_load_llm_api_key_reResolvesOnEachCall(self, monkeypatch):
        # GIVEN a key in the environment, resolved once:
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-one")
        assert llm_auth.load_llm_api_key() == "sk-one"

        # WHEN the environment changes and load runs again,
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-two")
        # THEN the new value is picked up (load always re-resolves; the
        # app simply only ever calls it at startup):
        assert llm_auth.load_llm_api_key() == "sk-two"


class TestGetLlmApiKey:
    """get_llm_api_key(): lazy access for request paths."""

    def test_get_llm_api_key_lazyLoad_resolvesOnFirstAccess(self, monkeypatch, tmp_path):
        # GIVEN a key file but no explicit load_llm_api_key() call
        # (the test client skips the startup lifespan):
        write_key_file(tmp_path, "llm_api_key = sk-lazy\n")

        # WHEN the request path asks for the key,
        # THEN it is resolved on first access:
        assert llm_auth.get_llm_api_key() == "sk-lazy"

    def test_get_llm_api_key_afterInvalidate_resolvesAgain(self, monkeypatch):
        # GIVEN a resolved env-var key,
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-a")
        assert llm_auth.get_llm_api_key() == "sk-a"

        # WHEN the cache is invalidated and the env changes,
        llm_auth.invalidate_llm_api_key()
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-b")
        # THEN the next access sees the new value:
        assert llm_auth.get_llm_api_key() == "sk-b"

    def test_get_llm_api_key_noSource_returnsNone(self, monkeypatch):
        # GIVEN no sources at all,
        monkeypatch.delenv(llm_auth.ENV_VAR_NAME, raising=False)
        llm_auth.invalidate_llm_api_key()

        # WHEN the request path asks for the key,
        # THEN None is returned (no header will be sent):
        assert llm_auth.get_llm_api_key() is None


class TestKeyNeverLogged:
    """The key value must never reach the log (docs: 'NEVER logged')."""

    @pytest.mark.parametrize("source", ["env", "file"])
    def test_load_llm_api_key_keyValue_absentFromAllLogRecords(self, source, monkeypatch, tmp_path, caplog):
        sentinel = "sk-sentinel-never-in-logs"
        if source == "env":
            # GIVEN the key in the environment:
            monkeypatch.setenv(llm_auth.ENV_VAR_NAME, sentinel)
            llm_auth.invalidate_llm_api_key()
        else:
            # GIVEN the key in the (tmp) key file:
            write_key_file(tmp_path, f"llm_api_key = {sentinel}\n")

        # WHEN the key is loaded (the only code path that logs about it),
        with caplog.at_level(logging.INFO):
            llm_auth.load_llm_api_key()

        # THEN the log names the SOURCE but never the VALUE:
        assert sentinel not in caplog.text
        if source == "env":
            assert (
                "LLM API key loaded from environment variable TALKWITHME_LLM_API_KEY"
                in caplog.text
            )
        else:
            assert f"LLM API key loaded from {llm_auth.KEY_FILENAME}" in caplog.text


class TestSetAndClearLlmApiKey:
    """The UI management path: set_llm_api_key / clear_llm_api_key /
    llm_api_key_source. The conftest autouse fixture points
    llm_auth._PROJECT_ROOT at tmp_path, so writes land there."""

    def test_set_llm_api_key_writes_parseable_file(self, tmp_path):
        # GIVEN the UI submits a new key,
        llm_auth.set_llm_api_key("sk-ui-123")

        # THEN the documented file format was written AND the next
        # resolution returns exactly that key (round-trip):
        text = (tmp_path / llm_auth.KEY_FILENAME).read_text(encoding="utf-8")
        assert f"{llm_auth.KEY_FILENAME} = sk-ui-123" in text
        assert llm_auth.get_llm_api_key() == "sk-ui-123"

    def test_set_llm_api_key_file_is_owner_only_mode(self, tmp_path):
        # GIVEN the UI stores a key,
        llm_auth.set_llm_api_key("sk-ui-123")

        # THEN the secret file is restricted to owner read/write (0600),
        # not the default 0644/0664 the umask would otherwise give it:
        import stat
        mode = (tmp_path / llm_auth.KEY_FILENAME).stat().st_mode
        assert stat.S_IMODE(mode) == 0o600

    def test_set_llm_api_key_no_loose_permission_window_before_replace(self, tmp_path, monkeypatch):
        # Hardening from gate t_54e47e41: the key file must never exist with
        # loose permissions, not even microscopically. The old code wrote the
        # key file with the umask (0644/0664) and THEN chmod'd it to 0600,
        # leaving a window where the secret was group/world-readable.
        import stat

        observed = {}

        real_replace = os.replace

        def recording_replace(src, dst):
            # Inspect the source file's mode at the moment it is about to
            # become visible at the final path.
            observed["mode"] = stat.S_IMODE(os.stat(src).st_mode)
            return real_replace(src, dst)

        monkeypatch.setattr(os, "replace", recording_replace)
        llm_auth.set_llm_api_key("sk-ui-123")

        assert observed.get("mode") == 0o600, (
            "the key file was swapped into place before its 0600 mode was set"
        )

    def test_set_llm_api_key_failure_leaves_no_temp_and_keeps_old_key(self, tmp_path, monkeypatch):
        # The atomic-write pattern must not corrupt or half-overwrite:
        # a failure before os.replace() leaves the previous key file intact
        # and no stray temp file behind.
        llm_auth.set_llm_api_key("sk-old")

        def failing_replace(src, dst):
            raise OSError("simulated disk failure")

        monkeypatch.setattr(os, "replace", failing_replace)
        with pytest.raises(OSError):
            llm_auth.set_llm_api_key("sk-new")

        assert (tmp_path / llm_auth.KEY_FILENAME).read_text(
            encoding="utf-8"
        ).count("sk-old") == 1
        assert not (tmp_path / f"{llm_auth.KEY_FILENAME}.tmp").exists()

    def test_set_llm_api_key_invalidates_cache_next_request_sees_it(self, monkeypatch):
        # GIVEN a stale key cached from the environment:
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-old")
        assert llm_auth.get_llm_api_key() == "sk-old"
        monkeypatch.delenv(llm_auth.ENV_VAR_NAME)

        # WHEN the UI stores a different key,
        llm_auth.set_llm_api_key("sk-new")

        # THEN the next request sees the new key — no restart:
        assert llm_auth.get_llm_api_key() == "sk-new"

    def test_set_llm_api_key_stripsSurroundingWhitespace(self, tmp_path):
        # GIVEN a pasted key with padding:
        llm_auth.set_llm_api_key("  sk-padded  ")

        # THEN the stored (and re-resolved) key has no padding:
        assert llm_auth.get_llm_api_key() == "sk-padded"

    @pytest.mark.parametrize("blank", ["", "   ", "\t"])
    def test_set_llm_api_key_blank_raises(self, tmp_path, blank):
        # GIVEN a blank submission,
        with pytest.raises(ValueError):
            llm_auth.set_llm_api_key(blank)
        # THEN nothing was stored:
        assert not (tmp_path / llm_auth.KEY_FILENAME).exists()

    def test_set_llm_api_key_withLineBreaks_raises(self, tmp_path):
        # GIVEN a key smuggling a line break (would corrupt the file
        # format by injecting a second line):
        with pytest.raises(ValueError):
            llm_auth.set_llm_api_key("sk-bad\nllm_api_key = injected")
        assert not (tmp_path / llm_auth.KEY_FILENAME).exists()

    def test_clear_llm_api_key_removes_file_and_cache(self, tmp_path, monkeypatch):
        # GIVEN a key stored via the UI,
        llm_auth.set_llm_api_key("sk-gone")
        assert llm_auth.get_llm_api_key() == "sk-gone"

        # WHEN it is cleared,
        llm_auth.clear_llm_api_key()

        # THEN the file is gone AND the next request runs keyless:
        assert not (tmp_path / llm_auth.KEY_FILENAME).exists()
        monkeypatch.delenv(llm_auth.ENV_VAR_NAME, raising=False)
        assert llm_auth.get_llm_api_key() is None

    def test_clear_llm_api_key_without_file_is_safe(self, tmp_path):
        # GIVEN no key file at all,
        llm_auth.clear_llm_api_key()  # MUST NOT raise (no-op clear)
        assert llm_auth.get_llm_api_key() is None

    def test_llm_api_key_source_reports_env_file_or_none(self, tmp_path, monkeypatch):
        # GIVEN no sources,
        monkeypatch.delenv(llm_auth.ENV_VAR_NAME, raising=False)
        assert llm_auth.llm_api_key_source() is None

        # WHEN a file key is stored,
        llm_auth.set_llm_api_key("sk-file")
        # THEN the source is the file:
        assert llm_auth.llm_api_key_source() == "file"

        # WHEN the env var is also set (the precedence rule),
        monkeypatch.setenv(llm_auth.ENV_VAR_NAME, "sk-env")
        # THEN the source reports the env var — the UI must not offer to
        # clear a key it cannot clear:
        assert llm_auth.llm_api_key_source() == "env"

    def test_set_and_clear_never_log_the_key_value(self, tmp_path, caplog):
        # GIVEN a sentinel key,
        sentinel = "sk-" "SENTINEL"

        # WHEN it is stored and then cleared (the only UI paths that
        # log about the key),
        with caplog.at_level(logging.INFO):
            llm_auth.set_llm_api_key(sentinel)
            llm_auth.clear_llm_api_key()

        # THEN the value never reached the log:
        assert sentinel not in caplog.text
