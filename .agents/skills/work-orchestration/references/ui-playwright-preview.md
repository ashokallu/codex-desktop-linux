# Source UI Preview And Owner Approval

Use this lane for requested app UI changes: layout, styling, controls, labels,
tooltips, empty/error/loading states or accessibility. It extends
[design authoring](design-authoring.md); it does not replace its ownership,
state/neighbourhood inventory or classification receipt. Source edits and a
preview do not authorize a build, installation, restart, commit or push.

The required sequence is **inspect → author source preview → exercise → render →
inspect images → structured layout approval → promote the accepted UI**. Finish
the concrete preview and checks before requesting approval. Never ask the owner
to approve an unwritten layout or call screenshots installed acceptance.

## 1. Bind The Surface

- Identify the actual owning renderer/CSS, data producers, host bridge and tests.
  Classify adjacent composer, stats, menus and notifications as upstream, ours or
  generated. Do not restyle upstream DOM to make our surface look better.
- Inventory expanded/collapsed, empty, loading, ready, disabled, error, expired,
  granted, long-label, narrow, light/dark and keyboard/hover states. Capture the
  states affected by this change; name irrelevant states rather than fabricating
  them. Keep the actual controls and meanings unless the owner changes them.
- Record current source identity, exact edited files and layout constraints.
  Inspect file byte sizes first. Read the relevant windows of large renderers.
- If an assigned author lacks browser tools, the coordinator runs scoped
  captures and sends the evidence back. Preserve authorship and independent
  judge lineage; a parent's screenshot check is not an independent verdict.

## 2. Author A Local, Synthetic Fixture

Create a new `output/playwright/<task-slug>/` directory exclusively before
writing a fixture, generator, HTML or manifest. Never reuse an existing
evidence directory: a new capture subdirectory alone does not protect its
earlier inputs. Use a real exported source renderer wherever available. Follow
[UI Render](../../ui-render/SKILL.md) for the baseline. ACP uses
`acpTurnPickerFactory` with `council-preview.cjs` for ACP Agents and
`acpTaskInlineFactory` with `preview.cjs` for retained Session cards. See
[the ACP recipe](../../ui-render/references/acp-source-render.md) for both.
A standalone prototype is acceptable when a source renderer cannot be isolated;
label that limit and port the accepted design into production source afterward.

Keep fixture data synthetic: no credentials, user messages, authenticated
browser profile, real grants or inference. Deny network access. A fixture may
mock host responses, but must not disable the production validator to get a
green result. Keep upstream representations explicitly labelled as placeholders.

The HTML exposes `window.setPreviewState(name)`, which sets the named fixture
state and returns only after its data is updated. The capture helper waits for
the owned canvas and two animation frames. Keep source and fixture generation
separate so a stale embedded renderer cannot masquerade as current source.

For ACP, a task-specific generator can embed the real factory and its synthetic
fixture into the authored HTML, using this construction:

```js
const { acpTurnPickerFactory } = require('./linux-features/acp-task-ui/patch.js');
const setup = require('./output/playwright/example/fixture.cjs');
const script = `window.acpTurnPickerFactory=${acpTurnPickerFactory.toString()};(${setup.toString()})();`;
// Insert script into the synthetic HTML's script element; include its CSP and
// owned mount. The fixture mounts Entry and implements setPreviewState.
```

Retain that small generator with the fixture; run it again after source edits.
Include the renderer, fixture and generator in `sourceFiles`. The capture helper
is reusable; feature-specific fixture generation and assertions stay with the
feature. The council example's `setCouncilFixture` can be wrapped by
`setPreviewState` for the supported scenario names.

Write a manifest (paths are relative to the repository). Inspect each generated
manifest before its first parse, and inspect it again after any change:

```json
{
  "schemaVersion": 1,
  "synthetic": true,
  "html": "output/playwright/example/preview.html",
  "output": "output/playwright/example/captures-1",
  "canvas": "[data-owned-preview]",
  "timeZone": "Asia/Calcutta",
  "sourceFiles": ["linux-features/example/renderer.js"],
  "cases": [
    {"id":"desktop-current","width":1100,"height":900,"theme":"dark","state":"current"},
    {"id":"narrow-current","width":420,"height":1000,"theme":"dark","state":"current"},
    {"id":"light-current","width":1100,"height":900,"theme":"light","state":"current"},
    {"id":"desktop-loading","width":1100,"height":900,"theme":"dark","state":"loading"},
    {"id":"desktop-error","width":1100,"height":900,"theme":"dark","state":"error"}
  ]
}
```

Use the client's timezone when local dates/deadlines matter; the example is not
a global default. Optional case `focus` and `hover` selectors must target our
controls. Use optional `expectVisible` to wait for a tooltip or state-specific
element before capture. Include tooltip/focus screenshots when those mechanisms change.
Each case needs a distinct name. A revision uses a **new** capture directory and
log; do not overwrite the previous review evidence.

## 3. Run The Maintained Capture Command

Use [`scripts/ui-preview.mjs`](../../../../scripts/ui-preview.mjs), not a new
one-off screenshot coordinator. Run `node scripts/ui-preview.mjs --help` to
confirm flags. Resolve Node/packages with the workspace-dependency tool when
available. The helper requires installed `playwright-core` with `ariaSnapshot`
and WebSocket routing (1.49+); it never installs packages or downloads a browser.
Use an existing sandboxed Chromium/Chrome executable. Do not add `--no-sandbox`.

Some agent environments cannot call the Desktop workspace-dependency tool even
when they can read its already-installed bundle. A missing
`node_modules` in the worktree is not evidence that Playwright is unavailable.
In that session, check the bundle and browser before reporting a blocker:

```bash
UI_DEPS_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/codex-runtimes/codex-primary-runtime/dependencies/node"
test -x "$UI_DEPS_ROOT/bin/node"
test -d "$UI_DEPS_ROOT/node_modules/playwright-core"
command -v google-chrome || command -v chromium || command -v chromium-browser
```

When those checks pass, use the bundle's `bin/node` as `UI_NODE`, its
`node_modules` as `UI_NODE_MODULES`, and the discovered browser as `UI_BROWSER`.
Verify them from the actual execution environment: sandboxed sessions may
not expose the host bundle or the browser's target under `/opt`. A trusted-host
check proves only that route. If a confined session cannot access the tools,
report that limitation; do not widen its mounts, use a live browser profile,
disable the browser sandbox, or install packages as an improvised workaround.

Validate a short, private disk-backed `TMPDIR` using the build skill's
`scripts/socket-workspace.mjs`. Browser profiles and inspection output must
not go to RAM-backed `/tmp`. Set task-specific variables; never repurpose HOME,
CODEX_HOME or other system variables. With paths resolved from actual discovery:

```bash
TMPDIR="$UI_TMP" "$UI_NODE" "$UI_BUILD_SKILL/scripts/run-guarded-command.js" \
  --phase js-skill-validation --repo "$PWD" --app-root /opt/codex-desktop \
  --role "tmpdir=$UI_TMP" \
  --role "eval_workspace=$PWD/output/playwright/example" \
  --log-file "$UI_RUN/render-1.log" \
  -- "$UI_NODE" scripts/ui-preview.mjs \
  --manifest output/playwright/example/manifest.json \
  --modules "$UI_NODE_MODULES" --browser "$UI_BROWSER" \
  > "$UI_RUN/render-1.guard.json"
```

The evidence directory and capture parent must already exist. The maintained
helper creates the new capture directory exclusively, uses a fresh profile,
blocks HTTP/WebSocket requests, records source/fixture/manifest and PNG SHA-256
bindings, captures at device scale 1, saves an accessibility snapshot per case,
checks horizontal overflow/page errors and closes the browser. It disables
component/model downloads. A failed render remains failed; retain its report
and guard, fix the named cause and choose a new output directory.

## 4. Exercise And Inspect

The helper's `UI_PREVIEW_RENDERED` result proves capture, not product correctness.
Add the smallest feature-specific Playwright interaction check alongside the
fixture, using the same browser/dependency and guard setup. Exercise the changed
control, its disabled/loading/error behaviour, keyboard focus and hover exit;
verify the actual result and retained data. Include narrow wrapping, tooltip
clipping/dismissal and long labels when relevant. Do not mirror implementation
details with tests that cannot fail for the reported regression.

Inspect **every** captured PNG at original resolution with the image-view tool.
Confirm the requested primitives exist, text/controls fit, the right state was
drawn, tooltips dismiss, no control is cropped and neighbouring surfaces retain
their ownership. Review the accessibility snapshots and interaction assertions.
An empty screenshot or missing target is not a pass. Keep a short evidence note:
what was inspected, fixture assumptions, actual checks and remaining installed
or Electron proof. Never infer live acceptance from a synthetic host response.

## 5. Present The Images And Request A Layout Decision

Show the actual images inline, labelled by state/viewport. Then give one concise
Markdown proposal naming the change, source binding, screenshots/report and
checks. Explain any open product choice. The complete proposal references the
PNG hashes and report hash so approval cannot silently move to different bytes.
Hash the exact trimmed UTF-8 proposal; use the first-party structured
`request_user_decision` in **approval** mode with that digest and a versioned
decision ID. Ask only for layout approval; do not bundle build/install/push or
provider-call authority into it. Feedback means revise, recapture and ask again.
Silence, a timeout, dismissed input or an unrelated approval is never acceptance.

If the structured decision capability is positively absent, finish the preview
and independent checks, identify that precise missing capability and hold UI
promotion. Do not simulate approval or replace the gate with an asynchronous
question. Existing user approval for the same unchanged bounded layout remains
valid; do not ask again because a nonvisual document or test changed.

## 6. Promote And Hand Off

After approval, integrate the accepted UI under existing source authority. A
prototype port must be rendered again from production source; material visual
or interaction changes need renewed approval. Source drift after capture makes
that capture stale. Validate the final target and perform the selected review.
Commit/build/install/restart only under their separate current authorization.

Report exact states: source edited, tests passed, preview rendered, owner layout
approved, package built, installed and live accepted. Link the images, manifest,
report and decision binding. Keep known failures and earlier capture versions.
Do not end while owned browser jobs or selected agents are still running.
