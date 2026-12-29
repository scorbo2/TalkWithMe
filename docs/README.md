# TalkWithMe design docs

Refer to the [README.md](../README.md) at the repo root level for current **user-facing**
documentation.

This directory holds the design rationale: why a feature is shaped the way it is, which
alternatives were rejected, and which bug classes a change must not reopen. `AGENTS.md`
holds only the *rule* plus a pointer into one of these files, so the two never duplicate
each other — the newest section at the end of a doc is the current contract, while the
"Current state" section near the top describes the state **before** that feature landed.

Two examples worth knowing exist for, because they are the ones `AGENTS.md` most often
points at: [`testing.md`](testing.md) (test architecture, the coverage map, and the
harness invariants a test can silently lose without going red) and
[`helper_mime_to_extension.md`](helper_mime_to_extension.md) (the shared MIME helper).

## Original implementation plans

Everything `AGENTS.md` does **not** cite is an original implementation plan: useful for
"why is it shaped like this", **not** authoritative on current behaviour.

- [feature_api_key.md](feature_api_key.md)
- [feature_cancel_tts_on_stop.md](feature_cancel_tts_on_stop.md)
- [feature_chat_persistence.md](feature_chat_persistence.md) — superseded in detail by
  `feature_persistence_path_safety.md`
- [feature_chat_rooms.md](feature_chat_rooms.md)
- [original_dev_plan.md](original_dev_plan.md)
- [BUG-refresh-sequence-restart.md](BUG-refresh-sequence-restart.md) — the refresh-restart
  bug's investigation + fix spec (selection precedence for replay clicks); the current
  contract lives in the selection-precedence comment in `static/tts.js` and in
  `docs/testing.md`.

Keep this list as plain markdown links (that is what the test reads), one bullet per
file, and keep mentions of *living* docs in backticks rather than links. Adding a doc
`AGENTS.md` already cites here is a test failure, not a formatting nit: this section
says "do not trust this for current behaviour", and `AGENTS.md` says the opposite about
the same file.

## What keeps this honest

`tests/test_docs.py` checks the documentation to the same standard it checks the API
table:

- every `.md` reference in `AGENTS.md` or in any doc resolves to a file that exists
  (a dead pointer is worse than none — it sends the next reader looking for a doc that
  was never written);
- every file in this directory is reachable, cited by `AGENTS.md` or listed above;
- no file is both cited by `AGENTS.md` and listed above;
- the `AGENTS.md` "API endpoints" table matches the routes actually registered.

New feature doc? Cite it from `AGENTS.md` where the rule lives, and put the *rule* an
agent must obey in `AGENTS.md` rather than re-telling the design there.
