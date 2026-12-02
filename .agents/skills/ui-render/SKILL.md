---
name: ui-render
description: Render and visually verify the existing and proposed ChatGPT Community UI from real repository renderers before designing or reviewing changes to panels, session cards, controls, and other visible surfaces.
---

# UI Render

Use this skill when an assignment asks what our app looks like, where a control
belongs, or how a proposed change should render. Use it for discovery, design,
implementation previews, and visual review. Use the [source preview lane](../work-orchestration/references/ui-playwright-preview.md)
for capture, interaction checks, and promotion evidence.

## See the existing UI first

1. Bind the checkout and revision. Identify the requested surface in the actual
   UI hierarchy and find the renderer that creates it. Record the visible label,
   parent, adjacent controls, and which parts are upstream, Community, or
   generated. Confirm that the renderer creates the requested surface.
2. Generate a preview with that renderer and synthetic data. Exercise the real
   controls in an isolated browser to reach the requested state. Open the outer
   card before its inner disclosures. Leave identifier-bearing disclosures
   closed in shared captures. Keep fixture code in a task-owned preview folder.
3. Open the baseline image with a vision-capable tool. Record the screenshot
   path, captured state and viewport, and what you see. Confirm that the target,
   its ancestors and relevant adjacent controls are visible, and that visible
   counts and labels match the requested fixture state. A passing capture
   report does not prove the state. Recapture a clipped, collapsed, loading,
   stale-state, or wrong-surface view. For ACP, use [the ACP recipe](references/acp-source-render.md).

## Design for the existing surface

Use the [design authoring guidance](../work-orchestration/references/design-authoring.md)
for state and ownership inventories. Apply these Community UI principles to
the measured surface:

- Measure the usable width and height inside the actual panel or card, including
  its scroll container and surrounding chrome. Check the narrow supported case.
  At compact widths, stack related controls and give each primary user journey
  one coherent section. Keep the active choice, important status, and next action
  easy to find. Put secondary detail behind a clearly labeled disclosure.
- Group controls by the task and what each action changes. Distinguish a draft
  from effective state. Put prerequisites, scope, and disabled reasons where the
  user makes the decision. Keep the source authorization behavior intact.
- Use a consistent, accessible button hierarchy. Start from existing palette and
  control treatments. Align shape, size, spacing, and hit areas across sections.
  Reserve strong emphasis for the primary action or a meaningful state. Combine
  color with text or icons, and verify focus, selected, disabled, and destructive
  states where they apply.
- Design with representative content and interaction. Identify which container
  owns scrolling. Verify long labels or payloads at the narrow width and exercise
  keyboard access to controls and content. Keep reading position stable when
  disclosures or incoming updates change the layout.

See the [ACP design principles](references/acp-source-render.md#design-for-acp)
for access settings and long agent conversations.

## Render the proposed change

Use the same renderer, fixture data, viewport, theme and relevant interaction
state for the candidate. Add the proposal at the observed seam. A design-only
layer can live in the preview fixture with the addition labeled. If the design
needs a new view, show the navigation and explain how an existing component gets
there. Preserve the existing controls and identify which behavior is simulated.
Check affected states, narrow layout, and keyboard controls. View the candidate
images and deliver the before and after files together.

## If a capability is missing

Name the missing renderer, browser, fixture state, or image-view capability.
Check the installed dependency bundle and browser before calling them missing.
When capture works but vision is unavailable, hand the images to Main for visual
inspection. When capture is unavailable, hand over the exact revision, owning
renderer, generator, fixture, manifest, interaction steps and expected states.
A source trace or browser DOM read can establish structure. Inspection of the
captured image establishes its appearance. Label a standalone concept or partial
reproduction with the missing surface.

Report source-rendered evidence with its fixture and revision. Claims about
the installed app require a separate observed installed-app check. A preview
does not authorize production edits, a build, installation, restart, or release.
