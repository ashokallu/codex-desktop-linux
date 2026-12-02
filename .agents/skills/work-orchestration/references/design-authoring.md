# Design Authoring

## Design Authoring

- **Lane ID:** `design-authoring`
- **Type:** owning lane
- **Use:** an admitted phase produces or revises a surface a person will look at:
  a UI component, layout, state set, mock, plate, spec, or visual direction.
- **Skip:** the work is source-only with no visible surface, or the request is
  read-only inspection of an existing surface with no proposed change.
- **Owner:** the parent or one explicitly bounded design author.
- **Does not own:** upstream DOM or CSS, product semantics the owner has not
  accepted, implementation, commit, build, install, restart, or runtime
  acceptance.
- **Allowed effects:** read-only inspection of source, docs, runtime captures and
  live surfaces; local design artifacts in a run-owned scratch path.
- **Inputs:** every state the target renders, the neighbourhood within one screen
  with its owners, the data the surface can actually retain, the current surface
  and what it already does well, and the accepted constraints.
- **Exit:** the artifact answers the requested question at 1:1, carries its own
  evidence note, and names remaining open product decisions.
- **Output:** artifact plus evidence note: what was inspected, what was assumed,
  which decisions belong to the owner, what stays `Pending Verification`.
- **Re-enter:** a state or neighbour is discovered late, ownership changes, a
  retained-datum assumption fails, or the owner rejects a product decision.
- **Tripwire:** a collapsed label, a single screenshot, or a plausible-looking
  mock is not evidence of a surface's specification.

Design work has no repository source of its own by default: a mock, plate or SVG
in a run-owned scratch path is still an admitted deliverable and still owes the
same evidence, the same 1:1 verification, and the same output contract.

## Before Expression

Use [UI Render](../../ui-render/SKILL.md) to capture and visually inspect the
existing surface before deciding its layout. Tie the state and ownership
inventories below to the rendered baseline and its owning source.

Five inventories are owed to a surface before the first mark on the page. They
are gates, not suggestions: each one has caught a real failure in this
repository's design work.

1. **Classify ownership.** For every element near the target, name it `upstream`,
   `ours`, or `generated`. The seam where our surface begins is the canvas.
   Upstream DOM is scenery.
2. **Inventory every state.** Not the states visible in the screenshot — all of
   them. Collapsed, expanded, empty, loading, error, expiring, unavailable,
   granted, disabled, permission-denied.
3. **Inventory the neighbourhood.** Every band within one screen of the target,
   above and below, with its owner. A component is not designed in isolation.
4. **Bind the data.** Name each field the design depends on and confirm the
   feature actually retains it. Designing against a number the feature cannot
   hold produces a beautiful impossibility.
5. **Read what already works.** The current surface is not a strawman. It
   encodes decisions someone made for reasons. Find the reasons before replacing
   anything, and adopt what it does well.

## Philosophy

These are the values the work is judged by. Each was paid for; each carries the
instance that produced it.

### Evidence before expression

A collapsed label is not a specification. A single screenshot is not a survey.
A redesign produced from either is a guess with typography.

*A component reading `▶ ACP council · No council · Select agents` was replaced
with a four-row popover on the strength of the words "Select agents". The real
surface carried model and effort choices per agent, multiple choices per agent,
per-choice worktree write permissions, adapter and CLI version diagnostics, auth
expiry with renewal commands, admission failures, and six actions including
revocation. The collapsed string was one of roughly ten content classes.*

### The surface is not ours alone

Designing inside someone else's component is not a style choice. In this
repository a clean build must preserve `resources/app.asar` byte-for-byte, so a
proposal to restyle an upstream control row is not merely wrong, it is
impossible. Know the boundary before drawing near it.

*A control was proposed for placement in the composer's own row, beside the
model picker, because it was semantically a "how this turn runs" setting. The
composer is upstream ChatGPT app DOM and is never touched.*

### Glance, then return

Every surface under a composer competes with the work the person is actually
doing. The test is not whether the design is beautiful on a plate but whether
someone can peek at it and be back at work in under a second. That means one
loud thing, hierarchy that can be read without being read, and honest silence
everywhere else. A panel that demands reading is a panel that steals attention
from the task.

*A two-tier instrument with labels above values was drawn at 52px where the
shipped bar cost 26px. It was more legible in isolation and worse in place. The
metric that can end a session kept a gauge; the label tier went; the unit word
did the naming; the row cost one line.*

### Colour carries state, never mood

Colour is a signal and is spent like one. If a colour encodes nothing, remove
it. If two colour systems compete for the same pixels, one is noise — usually
the decorative one. And never encode a state in colour alone: the figure, the
word or the shape must carry it too.

*A panel used green and red for health and a separate per-agent palette for
identity, on the same badges. Identity moved to neutral initial avatars; health
kept the only colour. Separately, a cache figure was coloured amber inside a
"pressure" state purely to match the surrounding theme — decoration wearing
state's clothes. Each figure's colour answers for itself.*

### Count to scan, name to act

A summary is for scanning; a problem is for acting. Counts tell you something is
wrong. Names tell you what. Both belong, in that order, and the name is the one
that earns the click.

*A summary row reading `6 ready · 1 expiring · 2 unavailable` was proposed as an
improvement on a heading that named each notice on its own line — `Error:
OpenCode auth expired`. The named form was better in exactly the case that
matters. It was adopted back.*

### Fixed slots, tabular figures

A figure that changes forty times a minute must never move what sits beside it.
Give every value a fixed slot and tabular numerals. Reflow is a defect even when
nothing is wrong, because motion in peripheral vision reads as news.

### The other states are the design

Empty, loading, error, expiring, granted, disabled and permission-denied are not
edge cases to be added afterwards. They are most of what a person sees when
something is going wrong — which is exactly when design earns its keep. A
happy-path mock is a fraction of the work and the least useful fraction.

### Destructive and creative are not siblings

`Revoke this turn's ACP access` does not sit beside `Save as favourite`.
Separate them by rule and by distance. An action that takes something away must
never look like one that keeps something.

### One thing open at a time

Progressive disclosure is respect. When a surface carries many things, the
default is scannable and one is open. Nine panels expanded at once is not
information; it is a wall. Master-detail over accordion where the list must stay
visible while one item is edited.

### Keep the seam visible in the work

When presenting a design, label what is upstream and what is ours. If a viewer
can mistake four labelled states of one design for four competing designs, the
presentation has failed independently of the design.

## Product Semantics Stay With The Owner

Two kinds of decision pass through a design phase and they do not share an owner.

- **Direction** — composition, hierarchy, type, spacing, restraint, how a state
  is encoded, what is quiet. These are the author's to make and to defend.
- **Product semantics** — what data appears, what a colour means, what is
  removed or renamed, what an action does, what a state is called. These are the
  owner's. Present them as options with the trade-off stated; never resolve them
  silently.

A silently resolved product semantic is worse than an open question, because it
arrives looking finished.

Use the [Required User Input Gate](routing-policy.md#required-user-input-gate)
when a required product decision blocks the phase. Never resolve it by drawing.

## Verification

For requested app UI changes, follow the
[Playwright source UI preview and owner approval lane](ui-playwright-preview.md).
Use the actual source renderer when available, synthetic host data, a fresh
network-blocked browser and the maintained capture command. Exercise the changed
interactions, inspect the screenshots, then show the images and obtain a
structured layout decision before promoting a new layout. The coordinator
supports authors who lack browser tools; authorship and judge lineage remain
intact. Existing approval for unchanged layout remains valid.

An artifact that renders is not an artifact that is correct. Before presenting,
inspect at 1:1 — actual size, never a thumbnail. Confirm every primitive was
actually emitted into the output, every text run fits its slot, and every state
intended was actually drawn. A well-formed file can still be missing whole
classes of chrome, and only 1:1 inspection finds it.

## Output Contract

The deliverable ships with an evidence note naming: what was inspected, what was
assumed, which product decisions remain the owner's, and what stays
`Pending Verification`.
