"""Docs consistency: AGENTS.md's API table must match the registered routes,
and the documentation cross-references must not rot.

Two things are locked here.

1. The endpoint table is hand-maintained next to the code, so it drifts
   silently (it has, historically). These tests extract the real /api/ routes
   from the FastAPI app and compare them against the markdown table, failing
   loudly if either set diverges. Route metadata (methods, paths) is static
   at import time, so no lifespan, config, or network access is needed.

2. `AGENTS.md` deliberately holds only *pointers* — the rule plus a link to the
   feature doc that carries the narrative (that split is the reason the file is
   ~40% smaller than it was). A pointer that goes nowhere is worse than no
   pointer, because it sends the next reader looking for a doc that never
   existed, and an uncited doc is invisible forever. So every `.md` reference in
   `AGENTS.md` or in a doc must resolve, and every file in `docs/` must be
   reachable — cited by `AGENTS.md` or listed in `docs/README.md` as an
   original implementation plan. The two sources may not *both* claim a doc:
   `docs/README.md` calls what it lists "not authoritative on current
   behaviour", so a doc cited by `AGENTS.md` must not appear there.
"""

import re
from collections import Counter
from pathlib import Path

from app.main import app

REPO_ROOT = Path(__file__).resolve().parent.parent
AGENTS_MD = REPO_ROOT / "AGENTS.md"
DOCS_DIR = REPO_ROOT / "docs"

# A markdown reference: any path-shaped token ending in .md. Deliberately loose
# — it catches bare names, `docs/x.md` in backticks, and [text](x.md) links
# alike, so a doc cannot hide a reference by choosing a different spelling.
_MD_REF_RE = re.compile(r"((?:[A-Za-z0-9_.+-]+/)*[A-Za-z0-9_.+-]+\.md)")

# A markdown link target only — used where the difference between "this file is
# linked here" and "this file is merely mentioned in a sentence" is the whole
# point (the docs index's plan list).
_MD_LINK_RE = re.compile(r"\]\(([^)\s]+\.md)\)")

# `prompt.md` is a per-persona file ON DISK (Personas/<Name>/prompt.md), not a
# design doc. Matching it here would turn a persona-storage discussion into a
# broken-link report.
_NON_DOC_MD_NAMES = {"prompt.md"}

# References into the sibling tts-serve checkout: real files, not this repo's,
# and not something a TalkWithMe docs test can or should keep valid.
_EXTERNAL_MD_PREFIXES = ("tts-serve/",)

# Named by an old plan as a file to mark obsolete; it never existed in this repo.
# A historical instruction, not a promise the tree has to keep.
_KNOWN_ABSENT_HISTORY = {"future_PersonaConfig.md"}

# Starlette auto-registers HEAD (for GET routes) and OPTIONS; they are not
# part of the documented API surface.
_IGNORED_METHODS = {"HEAD", "OPTIONS"}


def _actual_api_routes() -> set[tuple[str, str]]:
    """(METHOD, path) pairs exposed by the app, scoped to /api/ routes.

    Derived from the OpenAPI schema rather than app.routes: modern
    Starlette keeps included routers as lazy wrapper nodes in app.routes,
    so a flat scan no longer enumerates them, and the schema is the public
    surface the table actually documents. (It is also what HEAD/OPTIONS
    filtering falls out of for free — the schema lists neither.)
    Scoped to /api/ on purpose: the table documents the API, not the UI
    (GET /) or the /static mount.
    """
    routes = set()
    for path, operations in app.openapi()["paths"].items():
        if not path.startswith("/api/"):
            continue
        for method in operations:
            if method.upper() in _IGNORED_METHODS:
                continue
            routes.add((method.upper(), path))
    return routes


def _documented_api_routes() -> list[tuple[str, str]]:
    """(METHOD, path) pairs from the '## API endpoints' table in AGENTS.md.

    Returns a list (not a set) so the test can also detect duplicate rows.
    """
    text = AGENTS_MD.read_text(encoding="utf-8")
    match = re.search(
        r"^## API endpoints\s*$(.*?)(?=^## |\Z)",
        text,
        re.MULTILINE | re.DOTALL,
    )
    assert match, "AGENTS.md is missing the '## API endpoints' section"

    rows = []
    for line in match.group(1).splitlines():
        line = line.strip()
        if not line.startswith("|"):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) < 2:
            continue
        method, path = cells[0], cells[1]
        # Skip the header row and the |---|---|---| separator row.
        if method.upper() == "METHOD" or set(method) <= {"-"}:
            continue
        method = method.strip("`").upper()
        # The table annotates one endpoint with an illustrative query string
        # (?room=<room>); route paths carry no query part.
        path = path.strip("`").split("?", 1)[0]
        rows.append((method, path))

    assert rows, "The AGENTS.md '## API endpoints' table contains no data rows"
    return rows


def _markdown_doc_refs(source: Path) -> set[str]:
    """Every `.md` reference written in `source`, as written (not resolved).

    Globs (`docs/feature_*.md` — `AGENTS.md` uses them to describe a *class* of
    docs) are skipped: they name a pattern, not a file, and demanding that the
    pattern exist would only teach the next author to write the sentence
    without the backticks.
    """
    return _markdown_doc_refs_from_text(source.read_text(encoding="utf-8"))


def _markdown_doc_refs_from_text(text: str) -> set[str]:
    refs = set()
    for ref in _MD_REF_RE.findall(text):
        if "*" in ref or ref in _NON_DOC_MD_NAMES or ref in _KNOWN_ABSENT_HISTORY:
            continue
        if ref.startswith(_EXTERNAL_MD_PREFIXES):
            continue
        refs.add(ref)
    return refs


def _resolve(ref: str, source: Path) -> Path:
    """Where `ref` (as written in `source`) would have to live.

    A `docs/...` path is repo-root-relative; anything else is tried relative to
    the referring file first (so `testing.md` inside `docs/` works), then from
    the repo root (`AGENTS.md`, `../README.md`), then inside `docs/` (a doc
    citing a sibling with the repo-root spelling it used before the move).
    """
    candidates = [REPO_ROOT / ref] if ref.startswith("docs/") else [
        source.parent / ref, REPO_ROOT / ref, DOCS_DIR / ref,
    ]
    return next((c for c in candidates if c.exists()), candidates[0])


_PLAN_HEADING = "## Original implementation plans"


def _doc_index_plan_list() -> set[str]:
    """File names `docs/README.md` files under its plans heading.

    Parsed from that one heading's section rather than from the whole index, so
    the index is free to link a living doc while explaining the split. The
    contract is stated in `docs/README.md`: every doc `AGENTS.md` does not cite
    is linked under that heading. The assertion below is the scraper self-check
    — a renamed heading would otherwise return an empty set and make the
    contradiction test vacuously green.
    """
    text = (DOCS_DIR / "README.md").read_text(encoding="utf-8")
    start = text.find(_PLAN_HEADING)
    assert start != -1, f"docs/README.md lost its {_PLAN_HEADING!r} section"
    section = text[start + len(_PLAN_HEADING):]
    stop = re.search(r"^## ", section, re.MULTILINE)
    section = section[: stop.start()] if stop else section

    # Only the *list items* count as plans: they are markdown links. Prose in
    # the same section may mention a living doc in backticks ("superseded in
    # detail by…") without the index claiming it is stale.
    plans = {Path(ref).name for ref in _MD_LINK_RE.findall(section)}
    assert plans, "docs/README.md's plans section lists no docs; the scraper is broken"
    return plans


def test_doc_reference_scraper_finds_references_in_agents_md_and_in_docs():
    # GIVEN the documentation as it stands,
    refs_in_agents = _markdown_doc_refs(AGENTS_MD)
    refs_in_docs = {r for doc in DOCS_DIR.glob("*.md") for r in _markdown_doc_refs(doc)}

    # WHEN we check the scraper itself, rather than trusting a green suite that
    # may simply have scraped nothing,
    # THEN the scrapers must have found real cross-references to check.
    assert len(refs_in_agents) >= 10, (
        f"Expected AGENTS.md to cite its detail docs; scraped {sorted(refs_in_agents)}"
    )
    assert refs_in_docs, "No .md cross-reference found in any doc; the scraper is broken"


def test_every_markdown_doc_reference_resolves_to_an_existing_file():
    # GIVEN every .md reference written in AGENTS.md or in any design doc,
    sources = [AGENTS_MD, *sorted(DOCS_DIR.glob("*.md"))]
    unresolved = [
        f"{source.relative_to(REPO_ROOT)}: {ref} -> {target.relative_to(REPO_ROOT)}"
        for source in sources
        for ref in sorted(_markdown_doc_refs(source))
        if not (target := _resolve(ref, source)).exists()
    ]

    # THEN every pointer must lead somewhere,
    # because a doc split that leaves dead links behind is how a doc becomes a
    # dead end and the next agent re-derives the content from scratch.
    assert not unresolved, "Unresolvable .md references:\n  " + "\n  ".join(unresolved)


def test_every_design_doc_is_cited_by_agents_md_or_listed_as_a_plan():
    # GIVEN the docs on disk, the docs AGENTS.md points at, and the plans the
    # index admits are not authoritative,
    on_disk = {p.name for p in DOCS_DIR.glob("*.md")} - {"README.md"}
    cited_from_agents = {Path(_resolve(r, AGENTS_MD)).name for r in _markdown_doc_refs(AGENTS_MD)}
    listed_as_plans = _doc_index_plan_list()

    # THEN every doc must be reachable one way or the other. An uncited,
    # unlisted doc is invisible: no reader arrives, and it rots in peace.
    unreachable = sorted(on_disk - cited_from_agents - listed_as_plans)
    assert not unreachable, (
        "Design docs cited by neither AGENTS.md nor docs/README.md (cite them "
        "from AGENTS.md, list them as plans in docs/README.md, or delete them): "
        + ", ".join(unreachable)
    )


def test_docs_readme_plan_list_never_lists_a_doc_agents_md_relies_on():
    # GIVEN the same two lists,
    cited_from_agents = {Path(_resolve(r, AGENTS_MD)).name for r in _markdown_doc_refs(AGENTS_MD)}
    listed_as_plans = _doc_index_plan_list()

    # THEN they must not overlap. docs/README.md describes its list as "not
    # authoritative on current behaviour"; AGENTS.md pointing at one of those
    # as the detail of record means the two files disagree about whether the
    # reader should trust it — and the plan text is the older, wronger half.
    contradictory = sorted(cited_from_agents & listed_as_plans)
    assert not contradictory, (
        "docs/README.md files these as non-authoritative implementation plans "
        "while AGENTS.md cites them as the detail of record: "
        + ", ".join(contradictory)
        + ". Either update docs/README.md's list or stop citing them."
    )


def test_agents_md_api_endpoints_table_matches_registered_routes():
    actual = _actual_api_routes()
    documented_rows = _documented_api_routes()
    documented = set(documented_rows)

    duplicates = sorted(r for r, count in Counter(documented_rows).items() if count > 1)
    assert not duplicates, f"Duplicate rows in the AGENTS.md API table: {duplicates}"

    missing_from_docs = sorted(actual - documented)
    assert not missing_from_docs, (
        "Routes registered on the app but missing from the AGENTS.md API table: "
        + ", ".join(f"{method} {path}" for method, path in missing_from_docs)
    )

    ghost_rows = sorted(documented - actual)
    assert not ghost_rows, (
        "Rows in the AGENTS.md API table that match no registered route: "
        + ", ".join(f"{method} {path}" for method, path in ghost_rows)
    )
