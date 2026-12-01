"""Tests for app/persistence.py — history + audio storage on disk.

The persistence root is patched to tmp_path by the autouse fixture in
conftest.py; nothing here touches the real chatrooms/ directory.
"""

import base64
import json
import threading
from types import SimpleNamespace

import pytest

from app import persistence
from app.models import ChatMessage
from app.services.mime import EXTENSION_SAFE_RE_CLASS

B64_AUDIO = base64.b64encode(b"RIFF-fake-wav-bytes").decode("ascii")


def pin_staged_audio_hex(monkeypatch, hex8: str) -> None:
    """Make `_staged_audio_filename()` deterministic for one test.

    The staged name interpolates `uuid4().hex[:8]`, so any assertion about the
    *shape* of a staged name is a coin flip unless the hex is pinned — see
    test_blank_id_staged_name_whose_hex8_is_all_digits_is_still_clip_shaped
    for the case that used to fail roughly one run in forty. Pin it per test,
    never globally: other tests here rely on two staged files getting
    DIFFERENT names.
    """
    monkeypatch.setattr(
        persistence.uuid, "uuid4",
        lambda: SimpleNamespace(hex=hex8 + "0" * 24),
    )


# ---------------------------------------------------------------------------
# Message persistence
# ---------------------------------------------------------------------------

class TestPersistMessage:
    def test_persist_message_creates_history_file_with_user_sender(self):
        persistence.persist_message(
            "room1", ChatMessage(role="user", content="hello"), "id-1"
        )

        data = json.loads((persistence_root_path() / "room1" / "history.json").read_text())
        assert data["datetime"] is not None
        assert data["messages"] == [
            {"id": "id-1", "sender": "USER", "text": "hello", "audio": []}
        ]

    def test_persist_message_uses_persona_name_as_sender(self):
        persistence.persist_message(
            "room1",
            ChatMessage(role="assistant", content="hi there", persona="Luna"),
            "id-2",
        )
        msgs = persistence.load_history("room1")
        assert msgs[0]["sender"] == "Luna"

    def test_persist_message_assistant_without_persona_is_unknown(self):
        persistence.persist_message(
            "room1", ChatMessage(role="assistant", content="hi"), "id-3"
        )
        msgs = persistence.load_history("room1")
        assert msgs[0]["sender"] == "unknown"

    def test_persist_message_appends_in_order(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="a"), "id-1")
        persistence.persist_message("room1", ChatMessage(role="assistant", content="b", persona="Alex"), "id-2")
        persistence.persist_message("room1", ChatMessage(role="user", content="c"), "id-3")
        msgs = persistence.load_history("room1")
        assert [m["id"] for m in msgs] == ["id-1", "id-2", "id-3"]
        assert [m["sender"] for m in msgs] == ["USER", "Alex", "USER"]

    def test_persist_message_returns_the_message_id(self):
        assert persistence.persist_message(
            "room1", ChatMessage(role="user", content="x"), "keep-me"
        ) == "keep-me"

    def test_persist_message_updates_datetime(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="a"), "id-1")
        first = persistence.load_history_with_metadata("room1")["datetime"]
        persistence.persist_message("room1", ChatMessage(role="user", content="b"), "id-2")
        second = persistence.load_history_with_metadata("room1")["datetime"]
        assert second >= first  # ISO-8601 strings compare chronologically here


# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------

class TestLoadHistory:
    def test_load_history_missing_room_returns_empty_list(self):
        assert persistence.load_history("no-such-room") == []

    def test_load_history_with_metadata_missing_room_returns_skeleton(self):
        assert persistence.load_history_with_metadata("no-such-room") == {
            "datetime": None,
            "messages": [],
        }


class TestHistoryFileEncodingMigration:
    def test_load_history_migrates_cp1252_file_to_utf8(self, monkeypatch):
        """A cp1252-written history.json (pre-encoding-fix Windows file)
        must be read via the preferred-encoding fallback and rewritten UTF-8."""
        import locale

        monkeypatch.setattr(locale, "getpreferredencoding", lambda strict: "cp1252")

        room_dir = persistence_root_path() / "legacy"
        room_dir.mkdir(parents=True)
        # The é is a real character here: encoded as cp1252 it is the single
        # byte 0xE9, which is NOT valid UTF-8 — that's what trips the fallback.
        legacy_bytes = (
            '{"datetime": null, "messages": [{"id": "1", "sender": "USER", '
            '"text": "café au lait", "audio": []}]}'
        ).encode("cp1252")
        with pytest.raises(UnicodeDecodeError):
            legacy_bytes.decode("utf-8")  # sanity: the fixture really is non-UTF-8
        (room_dir / "history.json").write_bytes(legacy_bytes)

        msgs = persistence.load_history("legacy")
        assert msgs[0]["text"] == "café au lait"

        # One-shot migration: the file is now valid UTF-8.
        raw = (room_dir / "history.json").read_bytes()
        raw.decode("utf-8")  # raises if the rewrite did not happen

    def test_load_history_rejects_invalid_json(self):
        room_dir = persistence_root_path() / "broken"
        room_dir.mkdir(parents=True)
        (room_dir / "history.json").write_text("{not json", encoding="utf-8")
        with pytest.raises(json.JSONDecodeError):
            persistence.load_history("broken")


# ---------------------------------------------------------------------------
# Audio persistence
# ---------------------------------------------------------------------------

class TestAudioFilenames:
    def test_audio_file_extension_from_mime(self):
        assert persistence._audio_file_extension("audio/webm") == ".webm"
        assert persistence._audio_file_extension("audio/ogg") == ".ogg"

    def test_audio_file_extension_plus_suffix_ignored(self):
        assert persistence._audio_file_extension("application/problem+json") == ".problem"

    @pytest.mark.parametrize("mime,expected", [(None, ".bin"), ("", ".bin")])
    def test_audio_file_extension_missing_mime_falls_back_to_bin(self, mime, expected):
        assert persistence._audio_file_extension(mime) == expected

    def test_audio_filename_is_deterministic(self):
        assert persistence._audio_filename("abc", 1, "audio/webm") == "abc_1.webm"


class TestServeableAudioFilenames:
    """is_serveable_audio_filename: join-safe is not the same as serveable."""

    def test_persisted_clip_name_is_serveable(self):
        # GIVEN the names the app itself writes:
        # THEN they are serveable.
        assert persistence.is_serveable_audio_filename("d4ee3044_1.wav") is True
        assert persistence.is_serveable_audio_filename("d4ee3044_pending_a1b2c3d4.webm") is True

    def test_history_json_is_join_safe_but_not_serveable(self):
        # GIVEN the room's own bookkeeping file: it passes the join-safety rule
        # (no separators, not "."/".."), which is exactly why the audio
        # endpoint served the room's whole transcript when that was the only
        # check — the transcript is not a clip to replay.
        assert persistence._is_plain_filename(persistence.HISTORY_FILENAME) is True
        assert persistence.is_serveable_audio_filename(persistence.HISTORY_FILENAME) is False

    @pytest.mark.parametrize("name", ["../secrets.txt", "..\\secrets.txt", "nested/x.wav", "\x00.wav", "..", ".", 42, None])
    def test_path_shaped_or_untrusted_names_are_neither_join_safe_nor_serveable(self, name):
        assert persistence.is_serveable_audio_filename(name) is False

    @pytest.mark.parametrize("name", [
        # _write_history_file's scratch file is literally named this: in
        # ``target.with_suffix(".tmp")`` the ".json" is REPLACED, so killing the
        # process between the temp write and os.replace() leaves the blocked
        # transcript behind under a name a "value != history.json" denylist waves through.
        "history.tmp",
        "history.json.tmp",
        # Anything else that can only be room-internal clutter.
        "history.json.bak",
        "history.json.migrated",
        ".DS_Store",
        "sidecar_notes.txt",
        "settings.yaml",
    ])
    def test_room_internal_and_stray_names_are_not_serveable(self, name):
        # GIVEN a name that is a plain filename but is not named like a clip
        # (crash residue of the transcript, or clutter someone dropped into a
        # room directory),
        # THEN the audio endpoint refuses it.
        assert persistence._is_plain_filename(name) is True
        assert persistence.is_serveable_audio_filename(name) is False

    def test_history_tmp_is_join_safe_which_is_why_a_denylist_cannot_work(self):
        # GIVEN the crash residue: it passes join-safety exactly like
        # history.json did, which is the trap that made the single-name
        # block useless — the rule has to say "what IS a clip", never
        # "which internal files did I remember".
        assert persistence._is_plain_filename("history.tmp") is True
        assert persistence.is_serveable_audio_filename("history.tmp") is False

    @pytest.mark.parametrize("mime", [
        "audio/wav",
        "audio/webm;codecs=opus",
        "audio/ogg",
        "audio/mp4",
        "audio/x-m4a",     # -> .m4a: a real container no hand-written list has
        "audio/3gpp",      # -> .3gpp
        "audio/vnd.wave",  # -> .vndwave: whatever the MIME sanitizer emits is fine
        "audio/nonsense",
        # Adversarial-but-legal: mime_to_extension() filters a character SET,
        # so an extension may legitimately start with "_" or "-". The first
        # cut of the clip-shape allowlist required an alphanumeric first
        # character, and uploads advertising these were written to disk and
        # then 404'd on every replay attempt (write-only clips).
        "audio/_foo",      # -> ._foo
        "audio/-foo",      # -> .-foo
        "audio/_",         # -> ._   (a whole extension of one underscore)
        "audio/x-_weird",  # -> ._weird (vendor "x-" stripped, "_" survives)
        None,              # -> the .bin fallback
    ])
    def test_every_name_the_writers_produce_is_serveable_whatever_the_container(self, mime):
        # GIVEN either writer and any MIME a client may advertise: the shape
        # rule must never be the reason a genuine recording stops playing.
        # (An extension allowlist here would mute these silently — no error,
        # just dead replay buttons.)
        assert persistence.is_serveable_audio_filename(
            persistence._audio_filename("d4ee3044-1", 3, mime)) is True
        assert persistence.is_serveable_audio_filename(
            persistence._staged_audio_filename("d4ee3044-1", mime)) is True

    def test_allowlist_extension_class_is_imported_from_mime_never_recopied(self):
        # GIVEN the clip-name allowlist,
        # THEN its extension portion IS the character class app/services/mime.py
        # exports, not a hand-typed approximation of it. That hand-copy is what
        # drifted the first time (the writer saved "<id>_0._foo"; the endpoint
        # refused to serve it), and this is the guard that stops a third copy.
        assert EXTENSION_SAFE_RE_CLASS in persistence._CLIP_NAME_RE.pattern

    def test_empty_message_id_yields_an_unserveable_name_which_is_why_the_endpoint_rejects_it(self, monkeypatch):
        # GIVEN the blank message_id that upload_audio 422s (see
        # tests/test_routers_persistence.py), and a staged hex that is not
        # all decimal digits (see pin_staged_audio_hex):
        # THEN the names the writers would build are NOT clip-shaped, proving
        # the 422 is load-bearing rather than tidiness — the allowlist's base
        # segment needs at least one character before the "_".
        pin_staged_audio_hex(monkeypatch, "a1b2c3d4")
        assert persistence.is_serveable_audio_filename(
            persistence._audio_filename("", 0, "audio/wav")) is False
        assert persistence.is_serveable_audio_filename(
            persistence._staged_audio_filename("", "audio/wav")) is False

    def test_blank_id_staged_name_whose_hex8_is_all_digits_is_still_clip_shaped_so_the_422_is_the_real_guard(self, monkeypatch):
        # The honest boundary of the test above, pinned rather than sampled:
        # when the random hex happens to be all decimal digits (~2.3% of
        # names), "_pending_65498223.wav" satisfies the shape rule — base
        # "_pending", index "65498223" — so a blank-ID staged file WOULD be
        # serveable. Nothing in the app can create one, because upload_audio
        # 422s a blank message_id before either writer runs; that 422, not the
        # name shape, is what makes a blank-ID recording impossible.
        pin_staged_audio_hex(monkeypatch, "65498223")
        assert persistence.is_serveable_audio_filename(
            persistence._staged_audio_filename("", "audio/wav")) is True

    def test_file_named_exactly_like_a_clip_is_serveable_rule_boundary_is_the_name(self):
        # THEN the rule's accepted boundary is pinned: it discriminates by
        # name, so a file that is named exactly like a clip is indistinguishable
        # from one. Such a file can only be in a room directory because an
        # upload put it there (the writers derive names from message_id + MIME),
        # or someone placed it by hand — and a name-only endpoint has no basis
        # to refuse it. Deliberate, not an oversight.
        assert persistence.is_serveable_audio_filename("history_0.tmp") is True


class TestPersistAudio:
    def test_persist_audio_existing_row_names_by_index(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "m-1")

        name = persistence.persist_audio("room1", "m-1", B64_AUDIO, "audio/webm")

        assert name == "m-1_0.webm"
        assert (persistence_root_path() / "room1" / name).read_bytes() == b"RIFF-fake-wav-bytes"
        msgs = persistence.load_history("room1")
        assert msgs[0]["audio"] == [name]

    def test_persist_audio_second_upload_gets_next_index(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "m-1")
        persistence.persist_audio("room1", "m-1", B64_AUDIO, "audio/webm")
        name = persistence.persist_audio("room1", "m-1", B64_AUDIO, "audio/webm")
        assert name == "m-1_1.webm"
        msgs = persistence.load_history("room1")
        assert msgs[0]["audio"] == ["m-1_0.webm", "m-1_1.webm"]

    def test_persist_audio_no_row_stages_with_pending_name(self):
        name = persistence.persist_audio("room1", "m-future", B64_AUDIO, "audio/webm")

        assert "_pending_" in name
        assert name.startswith("m-future_")
        # The file is on disk even though the row does not exist yet.
        assert (persistence_root_path() / "room1" / name).read_bytes() == b"RIFF-fake-wav-bytes"
        # And no history file was created for the row.
        assert persistence.load_history("room1") == []

    def test_persist_audio_no_row_never_overwrites_other_staged_uploads(self):
        first = persistence.persist_audio("room1", "m-future", B64_AUDIO, "audio/webm")
        second = persistence.persist_audio("room1", "m-future", B64_AUDIO, "audio/webm")
        assert first != second
        assert (persistence_root_path() / "room1" / first).exists()
        assert (persistence_root_path() / "room1" / second).exists()

    def test_persist_message_attaches_staged_audio(self):
        staged = persistence.persist_audio("room1", "m-1", B64_AUDIO, "audio/webm")

        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "m-1")

        msgs = persistence.load_history("room1")
        assert msgs[0]["audio"] == [staged]

    def test_persist_message_then_direct_audio_uses_staged_count_as_index(self):
        staged = persistence.persist_audio("room1", "m-1", B64_AUDIO, "audio/webm")
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "m-1")

        name = persistence.persist_audio("room1", "m-1", B64_AUDIO, "audio/webm")

        msgs = persistence.load_history("room1")
        assert msgs[0]["audio"] == [staged, name]
        assert name == "m-1_1.webm"

    def test_persist_audio_staging_does_not_leak_between_rooms(self):
        persistence.persist_audio("roomA", "m-1", B64_AUDIO, "audio/webm")
        persistence.persist_message("roomB", ChatMessage(role="user", content="hi"), "m-1")
        assert persistence.load_history("roomB")[0]["audio"] == []

    def test_persist_message_only_drains_its_own_message_id(self):
        persistence.persist_audio("room1", "other-id", B64_AUDIO, "audio/webm")
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "m-1")
        assert persistence.load_history("room1")[0]["audio"] == []

    def test_persist_audio_invalid_base64_raises(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "m-1")
        with pytest.raises(Exception):
            persistence.persist_audio("room1", "m-1", "abc", "audio/webm")


# ---------------------------------------------------------------------------
# Concurrency
# ---------------------------------------------------------------------------

class TestConcurrency:
    def test_concurrent_persist_message_no_lost_updates(self):
        """The history file is read-modify-written under a lock; parallel
        writes must not clobber each other."""
        workers = 8
        errors = []

        def worker(index: int):
            try:
                persistence.persist_message(
                    "race",
                    ChatMessage(role="user", content=f"msg-{index}"),
                    f"id-{index}",
                )
            except Exception as exc:  # pragma: no cover - failure path
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(workers)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert errors == []
        ids = {m["id"] for m in persistence.load_history("race")}
        assert ids == {f"id-{i}" for i in range(workers)}


# ---------------------------------------------------------------------------
# delete_message
# ---------------------------------------------------------------------------

class TestDeleteMessage:
    def test_deletes_target_row_and_its_audio_siblings_untouched(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="first"), "id-1")
        persistence.persist_audio("room1", "id-1", B64_AUDIO, "audio/webm")
        persistence.persist_message(
            "room1", ChatMessage(role="assistant", content="second", persona="Luna"), "id-2"
        )
        persistence.persist_audio("room1", "id-2", B64_AUDIO, "audio/webm")

        result = persistence.delete_message("room1", "id-1")

        # The target row is gone from history.json...
        assert result is True
        msgs = persistence.load_history("room1")
        assert [m["id"] for m in msgs] == ["id-2"]
        assert msgs[0]["text"] == "second"
        # ...and its audio file is off disk.
        room_dir = persistence_root_path() / "room1"
        assert not (room_dir / "id-1_0.webm").exists()
        # The sibling's row AND audio file are untouched (text and disk).
        assert msgs[0]["audio"] == ["id-2_0.webm"]
        assert (room_dir / "id-2_0.webm").exists()

    def test_returns_true_on_successful_delete(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "id-1")

        assert persistence.delete_message("room1", "id-1") is True

    def test_unknown_message_id_returns_false_and_leaves_history_unchanged(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="a"), "id-1")
        before = (persistence_root_path() / "room1" / "history.json").read_bytes()

        result = persistence.delete_message("room1", "no-such-id")

        assert result is False
        # No write happened at all — the file is byte-identical.
        assert (persistence_root_path() / "room1" / "history.json").read_bytes() == before
        assert [m["id"] for m in persistence.load_history("room1")] == ["id-1"]

    def test_missing_room_returns_false_without_raising_or_creating(self):
        result = persistence.delete_message("never-existed", "id-1")

        assert result is False
        assert not (persistence_root_path() / "never-existed").exists()

    def test_pre_row_staged_audio_attached_to_row_is_deleted_with_it(self):
        # Audio uploaded before the row existed (the normal streaming-TTS /
        # STT flow) is staged, then attached to the row when it lands:
        staged = persistence.persist_audio("room1", "id-1", B64_AUDIO, "audio/webm")
        assert staged.startswith("id-1_pending_")
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "id-1")
        assert persistence.load_history("room1")[0]["audio"] == [staged]

        result = persistence.delete_message("room1", "id-1")

        assert result is True
        assert not (persistence_root_path() / "room1" / staged).exists()
        assert persistence.load_history("room1") == []

    def test_delete_of_rowless_staged_message_is_noop(self):
        # Staged audio with NO row yet: the row may still arrive (this is
        # what a 404 delete means to the caller), so the staging entry must
        # survive — a later persist_message() is still entitled to attach it.
        staged = persistence.persist_audio("room1", "id-1", B64_AUDIO, "audio/webm")

        result = persistence.delete_message("room1", "id-1")

        assert result is False
        assert persistence._pending_audio[("room1", "id-1")] == [staged]
        assert (persistence_root_path() / "room1" / staged).exists()
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "id-1")
        assert persistence.load_history("room1")[0]["audio"] == [staged]

    def test_sweep_removes_prefix_orphan_not_in_audio_array(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "id-1")
        # A stray file with this message's prefix that no row references
        # (e.g. a staging file from an upload that raced the delete):
        stray = "id-1_pending_deadbeef.webm"
        (persistence_root_path() / "room1" / stray).write_bytes(b"orphan")
        # A different message's file must NOT be touched by the sweep:
        persistence.persist_message(
            "room1", ChatMessage(role="assistant", content="x", persona="Luna"), "id-2"
        )

        result = persistence.delete_message("room1", "id-1")

        room_dir = persistence_root_path() / "room1"
        assert result is True
        assert not (room_dir / stray).exists()
        assert [m["id"] for m in persistence.load_history("room1")] == ["id-2"]

    def test_missing_audio_file_does_not_raise(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "id-1")
        persistence.persist_audio("room1", "id-1", B64_AUDIO, "audio/webm")
        # Simulate a file the user deleted by hand:
        (persistence_root_path() / "room1" / "id-1_0.webm").unlink()

        # missing_ok semantics — no exception, delete still succeeds:
        assert persistence.delete_message("room1", "id-1") is True
        assert persistence.load_history("room1") == []

    def test_unsafe_audio_entries_are_skipped_without_touching_files_outside_room(self):
        # history.json is hand-editable, so its "audio" arrays are data, not
        # trusted paths. A traversal entry must not let delete_message()
        # unlink files outside the room directory (or raise on a directory
        # unlink) — it must skip the unsafe entries, still delete the row,
        # and still remove the SAFE entry in the same array.
        room_dir = persistence_root_path() / "room1"
        room_dir.mkdir(parents=True)
        # A file OUTSIDE the room directory that a traversal entry would
        # target if the guard were absent:
        sentinel = room_dir.parent / "outside.txt"
        sentinel.write_bytes(b"must survive")
        # A safe, real audio file that must still be deleted:
        safe_file = room_dir / "id-1_0.webm"
        safe_file.write_bytes(b"safe audio")

        (room_dir / "history.json").write_text(json.dumps({
            "datetime": None,
            "messages": [
                {
                    "id": "id-1",
                    "sender": "USER",
                    "text": "hi",
                    "audio": [
                        "id-1_0.webm",      # safe — must be unlinked
                        "../outside.txt",   # traversal — must be skipped
                        "..\\outside.txt",  # other separator flavour
                        "..",               # the parent directory itself
                        42,                 # not even a string
                    ],
                },
                {"id": "id-2", "sender": "USER", "text": "sibling", "audio": []},
            ],
        }))

        assert persistence.delete_message("room1", "id-1") is True

        assert sentinel.read_bytes() == b"must survive"
        assert not safe_file.exists()
        assert [m["id"] for m in persistence.load_history("room1")] == ["id-2"]


class TestDeleteMessageConcurrency:
    def test_concurrent_delete_and_persist_no_lost_updates_or_corruption(self):
        """Interleaved persist_message / persist_audio / delete_message calls
        must not clobber each other: every worker owns a distinct message ID,
        so the final history is deterministic regardless of scheduling —
        even-indexed workers delete their own message after persisting it,
        odd-indexed workers persist + attach audio. The history file must be
        valid JSON throughout (a half-write would fail to parse)."""
        workers = 8
        errors = []

        def worker(index: int):
            message_id = f"id-{index}"
            try:
                persistence.persist_message(
                    "race",
                    ChatMessage(role="user", content=f"msg-{index}"),
                    message_id,
                )
                if index % 2 == 0:
                    persistence.delete_message("race", message_id)
                else:
                    persistence.persist_audio("race", message_id, B64_AUDIO, "audio/webm")
            except Exception as exc:  # pragma: no cover - failure path
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(workers)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert errors == []
        data = json.loads((persistence_root_path() / "race" / "history.json").read_text())
        remaining = {m["id"]: m for m in data["messages"]}
        assert set(remaining) == {f"id-{i}" for i in range(1, workers, 2)}
        for msg in remaining.values():
            assert len(msg["audio"]) == 1


# ---------------------------------------------------------------------------
# clear_room
# ---------------------------------------------------------------------------

class TestClearRoom:
    def test_clear_room_deletes_files_but_keeps_directory(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="a"), "id-1")
        persistence.persist_audio("room1", "id-1", B64_AUDIO, "audio/webm")

        persistence.clear_room("room1")

        room_dir = persistence_root_path() / "room1"
        assert room_dir.exists()
        assert list(room_dir.iterdir()) == []

    def test_clear_room_drops_staged_audio_from_registry(self):
        staged = persistence.persist_audio("room1", "m-1", B64_AUDIO, "audio/webm")

        persistence.clear_room("room1")

        # Staged file is gone from disk...
        assert not (persistence_root_path() / "room1" / staged).exists()
        # ...and a subsequent row for the same ID must not resurrect it.
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "m-1")
        assert persistence.load_history("room1")[0]["audio"] == []

    def test_clear_room_missing_room_is_a_noop(self):
        persistence.clear_room("never-existed")  # must not raise


# ---------------------------------------------------------------------------
# delete_room
# ---------------------------------------------------------------------------

class TestDeleteRoom:
    def test_delete_room_removes_the_directory_and_all_its_contents(self):
        persistence.persist_message("room1", ChatMessage(role="user", content="a"), "id-1")
        persistence.persist_audio("room1", "id-1", B64_AUDIO, "audio/webm")
        room_dir = persistence_root_path() / "room1"
        assert room_dir.exists()
        assert len(list(room_dir.iterdir())) == 2

        persistence.delete_room("room1")

        assert not room_dir.exists()

    def test_delete_room_drops_staged_audio_from_registry(self):
        staged = persistence.persist_audio("room1", "m-1", B64_AUDIO, "audio/webm")
        assert (persistence_root_path() / "room1" / staged).exists()

        persistence.delete_room("room1")

        # Staged file is gone from disk...
        assert not (persistence_root_path() / "room1" / staged).exists()
        # ...and a subsequent row for the same ID must not resurrect it.
        persistence.persist_message("room1", ChatMessage(role="user", content="hi"), "m-1")
        assert persistence.load_history("room1")[0]["audio"] == []

    def test_delete_room_missing_room_is_a_noop(self):
        persistence.delete_room("never-existed")  # must not raise


def persistence_root_path():
    """The (patched) persistence root for this test run."""
    return persistence._PERSISTENCE_ROOT
