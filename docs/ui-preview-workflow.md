# Source UI Preview Workflow

Use this inner loop for feature-owned renderer layout and state changes before
building Rosterloom. It executes the real source factories/runtime, not
a manually redrawn mock. Host data and the adjacent upstream composer are
fixtures. No installed files, admissions, credentials, providers, or upstream
DOM are touched. Browser CSP denies network connections and form submissions.

## Preview And Reload

From the repository root:

```bash
node scripts/ui/preview.cjs --surface both --serve --port 0
```

Open the printed loopback URL. Edit the owning source and reload: every GET
reloads its module and regenerates the page. `acp` and `stats` isolate either
surface. Stop this exact server with Ctrl-C after inspection; do not close
unrelated browser sessions or the installed app. This server exposes only `/`,
not repository files, and binds only `127.0.0.1`.

`--surface council` renders the real ACP Control Panel with a synthetic four-agent,
six-role inventory. Load the project council, toggle exact write choices and
change parallel hints without a real grant. The preview refuses Send/commit.
This surface does not use the installed bridge or any provider credentials.

The fixture controls are callable in the preview browser, not the installed app:

```javascript
setFixture('unconfirmed'); // ready, loading, empty, error, unconfirmed, failed
setStatsFixture('live'); // empty, live, background, complete, unknown
advanceStatsClock(1000);
```

For a standalone HTML artifact, use `--out <absolute-disk-directory>` instead
of `--serve`. Output is exclusive: choose a fresh directory rather than
overwriting prior evidence. Do not use RAM-backed `/tmp`.

## Headless Checks

Discover the bundled Node package directory with the workspace-dependencies
tool, or use an existing local `playwright-core`. Set `NODE_PATH` to that package
directory; no package installation or browser sandbox override is needed.
When the driver's default browser binary is absent, use an already installed
supported browser, for example `PLAYWRIGHT_BROWSER_CHANNEL=chrome`. Do not
download another browser merely to repair discovery. The runner is headless
and uses isolated contexts, never the owner's existing Chrome session.
Run materializing validation through the existing build/runtime guard with
absolute `tmpdir` and `eval_workspace` roles, a new log, and disk-backed `TMPDIR`.
The exact guarded command after `--` is:

```bash
node scripts/ui/check-preview.cjs --out "$RUN/browser-initial"
node scripts/ui/check-council-preview.cjs "$RUN/council-browser-initial"
```

It checks desktop, tablet, mobile and narrow containing panels; delivery
uncertainty, refresh errors, reconciliation and empty state; and live,
background, frozen and unknown Pace. Each case has an isolated browser context.
All independent cases run even after a failure. It writes source SHA-256 values,
`report.json` and screenshots, and exits nonzero for any failure.

Retain valid passes while repairing. Rerun only failed or dependency-invalidated
cases in a fresh output directory, for example:

```bash
node scripts/ui/check-preview.cjs --out "$RUN/browser-repair" --case mobile
```

After repairs, freeze the target and run two full final rounds in new output
directories. Inspect desktop and mobile screenshots at actual size. Include
keyboard/focus, larger text, light theme and feature-specific controls when the
change affects them; these twelve baseline cases are not universal coverage.
Record browser failures, console errors, source hashes and any omitted states.

The council runner checks dark/light desktop, a narrow containing panel, mobile
and zoomed light theme; Critic write-off/write-selected readiness; keyboard role controls;
Reset; the unchanged height ceiling; horizontal overflow and roster overlap.
Role-toggle checks exercise keyboard selection of a Planner/Critic-only team,
restoration of the last nonzero parallel count, explicit Off badges and the
next-Send summary. The near-black panel, lighter charcoal cards and fixture page
must remain distinct; card-to-panel contrast is measured, not inferred from a
theme label. Light surfaces and all model/status contrast checks remain covered.
Access-summary checks distinguish draft, host-confirmed access, write-enabled
counts and the turn ID, including a failed host recheck; every segment retains
4.5:1 text contrast in both themes.
It also asserts complete role borders, consistent vivid model/effort accents and
4.5:1 text contrast for every model accent, status, primary action and tooltip; checks the
selection-help tooltip, and captures expired credentials, missing write admission,
long model names, checking, granted access and access-check failure states. Keep
role boundaries visible. Model identity and status retain their written labels;
color is an additional scanning cue, never the only way to distinguish them.
Tooltip checks reproduce the old hover-filter containing-block collapse, then
verify readable bounds for both pointer hover and keyboard focus. Visibility
alone does not prove that a tooltip has usable width.

The adjacent Node tests are `scripts/ui/preview.test.cjs`, the stats feature's
`test.js`, and the affected ACP activity tests. The runner takes existing browser
runtime paths from its environment; no user-specific path belongs in source.

## Proof Boundary

This proves source renderer behavior under explicit fixtures, not real host
IPC, official-bundle anchors, packaging, admission, installation or provider
behavior. Keep the final official-bundle/package and installed smoke gates.
Do not rebuild for each CSS/state revision; build once after the source loop,
review and authorized commit are complete.

For another feature, add its own small source-backed fixture under that feature
directory, then register it in the preview generator and its rejection cases.
Never copy product DOM/CSS into a parallel implementation, import real user
state, connect a live IPC bridge, or expand the preview into a privilege route.
