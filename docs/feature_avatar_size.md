# Chat-bubble avatar size

Small quality-of-life feature: the user may pick how large the persona avatar
next to each assistant bubble is, from the **General settings** dialog, without
touching a stylesheet.

## Current state (before the feature)

`.bubble-avatar` in `static/style.css` was hard-coded to 64px, and the
assistant row's `gap: 12px` comment said *"Wider gap to match the larger
avatar"* — i.e. two numbers that belong to one another and could only be
changed by editing CSS and reloading. Personas with a proper avatar image got
a 64px disc; on a big monitor that is small, and there was no way to make the
personas easier to tell apart at a glance.

## Desired state

A **symbolic** size choice — Small / Medium / Large / X-Large — in the General
settings modal, where **"Medium" means "exactly what it looks like today"**. No
pixel field, no free-form size: the app should never be in a state where a
bubble avatar has no defined size.

The setting must apply to:

- live replies (the bubble being streamed right now),
- persisted history already on screen,
- and every later page load, on any browser.

## How it is wired

One symbolic name travels through four files that never import each other:

| File | Role |
|------|------|
| `app/config.py` | `AVATAR_SIZES` / `DEFAULT_AVATAR_SIZE` + `GeneralConfig.avatar_size` — the API contract, persisted in `settings.yaml` |
| `app/models.py` | `GeneralSettingsRequest.avatar_size` (`Optional[AvatarSize]`) + `GeneralSettingsResponse.avatar_size` (`AvatarSize`) — both halves of the API use the one `AvatarSize` alias from `app/config.py`, so the request cannot drift from what the response promises (and from what `/docs` advertises) |
| `templates/index.html` | `<select id="gsf-avatar-size">` — the options the user can pick |
| `static/state.js` | `AVATAR_SIZES` / `DEFAULT_AVATAR_SIZE` / `avatarSize` — the frontend copy of the name list |
| `static/utils.js` | `normalizeAvatarSize()` + `applyAvatarSize()` — the only writer of `body[data-avatar-size]` |
| `static/style.css` | `--bubble-avatar-size` / `-font` / `-gap` tokens + one `body[data-avatar-size="…"]` rule per alternative size |

### Why the preference lives in `settings.yaml`, not `localStorage`

The theme lives in `localStorage`; this one lives in the `general:` section of
`settings.yaml`. Two reasons:

1. the General settings dialog already round-trips that section (`PUT
   /api/settings` treats it as a partial update), so there was no new endpoint,
   no new save path, and no new dialog to get out of sync;
2. it is a property of *this installation*, not of the browser — the same
   readable bubble size on a different machine is the behaviour a single-user,
   self-hosted app wants.

It is **display-only** in the same way `general.persona_name_mentions` is: the
backend stores and serves it, but no LLM, TTS, STT or persistence code reads it.

### Why the pixels stay in CSS

`applyAvatarSize()` writes a single `data-avatar-size` attribute on `<body>`.
Nothing that *draws* a bubble knows the setting exists — not
`createAssistantBubble()`, not `setupAssistantBubble()`, not
`appendPersistedAssistantBubble()`. That is what makes the "applies to old
messages too" requirement free: the browser re-resolves the custom properties
for every `.bubble-avatar` on screen the moment the attribute changes.

It also means adding a size needs **no JS at all**: one `<option>` in the
modal, one `body[data-avatar-size="…"]` rule in the stylesheet, and the new name
in the two `AVATAR_SIZES` lists (`app/config.py`, `static/state.js`). Nothing in
`static/` enumerates the names, so there is no fourth place to remember.

## Values

| Name | Avatar | Initial font | Row gap |
|------|--------|--------------|---------|
| `small` | 44px | 1.05rem | 8px |
| `medium` (**default**) | 64px | 1.5rem | 12px |
| `large` | 96px | 2.25rem | 16px |
| `x-large` | 128px | 3rem | 20px |

The names are a ladder, not a menu: `tests/test_avatar_size.js` asserts the
options increase in pixels **in the order the modal lists them**, so a fifth
size added at a smaller px than its neighbour (or slotted between the wrong two)
fails loudly instead of offering an "X-Large" that shrinks the avatar.

`medium` is *not* a `body[data-avatar-size="medium"]` rule — it is the `:root`
default of the three tokens. That is deliberate: every installation predates
the setting, so its `settings.yaml` has no `avatar_size` key at all, and the
root default is what keeps those installations pixel-identical to before. The
attribute is written anyway (`"medium"`), it simply matches no override.

## Edge cases and gotchas

- **A hand-edited `settings.yaml` typo** (`avatar_size: big`, `Avatar_Size:`, a
  bare `avatar_size:`) must never abort startup over a cosmetic preference. The
  `GeneralConfig._coerce_hand_edited_yaml` validator catches it, logs
  `settings.yaml: invalid general.avatar_size 'big'; expected one of small,
  medium, large, x-large, assuming the default (medium)`, and carries on at
  medium. (That list is `", ".join(AVATAR_SIZES)`, so it cannot go stale.)
- **The API is strict, the config file is forgiving.** `PUT /api/settings` with
  an unknown name is a 422 (the `<select>` cannot produce one, so an unknown
  name means a hand-built request or a stale client — storing it would render
  at the default size with no explanation anywhere). An explicit `null` is *not*
  a value: it is the partial-update sentinel, so the current size is kept.
- **A value the frontend has never heard of** (a settings payload from an older
  or newer server) is normalized by `normalizeAvatarSize()` before it can do
  damage: the `<select>` shows Medium, and the next save sends `medium` rather
  than laundering the unknown string back into `settings.yaml`.
- **Only assistant rows change.** User rows have no avatar at all, and the
  sidebar / persona-picker / persona-editor bubbles keep their own fixed sizes:
  a compact list is a list, not a reply.
- **Bubbles get narrower as avatars get bigger.** `.message-row` is capped at
  `max-width: 80%`, and the avatar is `flex-shrink: 0`, so `large` costs the text
  column ~32px and `x-large` ~64px. On a phone-width chat panel `large` is
  noticeable (still readable, just taller bubbles) and `x-large` is genuinely
  cramped — on a 360px window the row leaves the text roughly 140px. Accepted
  trade-off rather than a layout bug: `x-large` is a big-screen option, and a
  responsive override (or a `min-width` floor on the text column) is the fix if
  it ever bothers anyone.
- **Upscaling.** An avatar uploaded as a 64×64 PNG looks soft at `large`. The
  browser scales what it is given (`object-fit: cover`); nothing in the app
  resamples avatar images.
- **The theme toggle also writes `body.dataset`** (`data-theme`). Different key,
  no interaction — but it is why the avatar rule is a `body[data-avatar-size=…]`
  selector rather than a class: theme and size stay independently switchable.

## Tests

- `tests/test_config.py` — `TestGeneralConfigAvatarSize` (defaults, the closed
  set, the warn-and-fall-back path, "a typo must not raise"), plus the
  `settings.yaml` read and save round-trips, and
  `TestAvatarSizeNameContract`, which scrapes the modal `<select>` and the
  `AVATAR_SIZES` literal out of `static/state.js` and demands they equal
  `app.config.AVATAR_SIZES`. That link is invisible to the Node suite (it cannot
  import Python), and without it a size added to the UI but not to the API is
  green in both suites while every save of it 422s.
- `tests/test_models.py` — the partial-update semantics of
  `GeneralSettingsRequest.avatar_size` (omitted = keep, unknown = rejected), and
  `TestGeneralSettingsResponseAvatarSize`, which pins the response side to the
  same set: every known name serializes (the response model must never be what
  500s a valid preference), an unknown one is refused, and the **generated JSON
  schema** carries an enum equal to `AVATAR_SIZES` — because the schema is what
  a client reads, and it is also the only thing the strict type actually buys.
- `tests/test_routers_settings.py` — GET exposes it, PUT round-trips it to
  `settings.yaml` (parametrized over `AVATAR_SIZES`, so a new name is covered
  through the HTTP layer the moment it joins the list), a save from the *Servers*
  dialog (no `general` section at all) preserves it, and a rejected value leaves
  the cached config untouched.
- `node tests/test_avatar_size.js` — the helper, the modal wiring, and the
  cross-file contract: the option list is **scraped from
  `templates/index.html`** and must match `AVATAR_SIZES` in `state.js` and the
  rules in `style.css` in both directions. It also pins `medium` to the
  historical 64px / 1.5rem / 12px tokens, asserts the scraped options form an
  ascending pixel ladder in modal order, forbids hard-coded pixels in
  `.bubble-avatar`, and guards that `utils.js` is the only writer of
  `body.dataset.avatarSize` and that no `static/*.js` compares a raw size
  string (that last guard's name list is scraped too — a hand-typed list stops
  guarding the newest name the day it appears).

---

## Boundaries and the four-edit rule

Deliberate boundaries: `PUT /api/settings` **422s** an unknown name (the `<select>` cannot produce one), while a hand-edited `settings.yaml` typo warns once at startup and falls back to `medium` (startup must never abort over a cosmetic preference). Only assistant rows are affected (user rows have no avatar), and the sidebar / picker / editor bubbles keep their own fixed sizes.

**Adding a size is four edits and zero JS**: the name in `AVATAR_SIZES` in `app/config.py` *and* `static/state.js`, one `<option>` in the modal, one `body[data-avatar-size="…"]` token rule in `style.css` — and both suites cross-check all four, because a name missing from the API list 422s every save of it while a name missing from CSS renders at the default size with no explanation. `x-large` (128px) is a big-screen option: `.message-row` is capped at `max-width: 80%` and the avatar is `flex-shrink: 0`, so it eats ~64px out of the text column.

Both suites cross-check all four sites: `tests/test_config.py::TestAvatarSizeNameContract`
(python ↔ template ↔ `state.js`) and `tests/test_avatar_size.js` (the modal `<select>` ↔
`style.css`, scraped rather than hand-listed, in **both** drift directions, and asserting the
selectable names form an ascending pixel ladder in modal order). That redundancy is the
point: a name missing from the API list 422s every save of it, and a name missing from CSS
renders at the default size with no explanation.

Also pinned there: `medium` is the pre-feature pixels and lives in the `--bubble-avatar-*`
`:root` tokens, so an `avatar_size`-less `settings.yaml` renders unchanged; `.bubble-avatar`
may only size from those tokens, never from hard-coded px; and an unknown size (older server
payload, hand-edited yaml, tampered `<select>`) normalizes to `medium` and is never laundered
back into the save payload.
