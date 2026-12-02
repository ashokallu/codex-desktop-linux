# Linux desktop rendering performance

Diagnosis of `VizCompositor` CPU use in the Codex desktop app on
guests without accelerated 3D.

## Symptom

With a conversation open, the app's GPU process (`/opt/rosterloom/ChatGPT
--type=gpu-process`) sits at 85–100% of one core and the window updates at
roughly ten frames per second, which reads as a frozen app. The incident
measurements showed no memory pressure or OOM kills.

The `VizCompositor` thread inside the GPU process accounts for most of the CPU
use in the incident samples.

## Cause

`glxinfo -B` on the guest reports `Device: SVGA3D … Accelerated: no … Video
memory: 1MB`, so there is no hardware 3D and every `backdrop-filter` blur is
rasterized on the CPU.

The chat composer carries that blur:

```
[data-composer-backdrop] .ComposerLayoutRoot-XCKS7O[data-composer-surface-variant=default]:not([data-composer-drag-active]) { --composer-layout-surface-backdrop-filter: blur(12px) }
.ComposerLayoutBody-uBBf1A { backdrop-filter: var(--composer-layout-surface-backdrop-filter); }
```

At runtime the composer is `.ComposerLayoutRoot-XCKS7O`, 1030×137 px with
`backdrop-filter: blur(12px)`, next to four `controlSurface-*` popovers at
`blur(24px)`. The sidebar adds
`.Sidebar-BrIv_Z[data-sidebar-sweep] { backdrop-filter: blur(20px) saturate(180%) contrast(1.04) }`.
Each frame the conversation behind the composer changes, the backdrop is
re-snapshotted and blurred on the CPU, and the compositor never idles.

## Measurements

Measured on an unaccelerated VMware guest with an active conversation open and
the window at 3774×2051 (7.74 MP):

| Configuration | GPU process | fps |
|---|---|---|
| baseline | 89.8% of one core | 10.7 |
| `--disable-gpu` | 92.3% | 8.1 |
| `--disable-gpu-compositing` | 92.8% | 9.0 |
| `--force-prefers-reduced-motion` | 69.4% (later run: 79.9%, no effect) | 18.7 |
| `backdrop-filter: none` | **19.2%** | **52.6** |
| plus animations/transitions off | 18.8% | 52.3 |
| plus filter/box-shadow off | 18.8% | 52.0 |
| window 1800×1050, blur off | 5.8% | 60.6 |
| window 1800×1050, blur on | 19.3% (vs 70.8% maximized) | — |

The GL switches increased GPU process CPU use in these runs. The session
already reported `prefers-reduced-motion: reduce`.

The empty home screen costs 13.8% at 57 fps in the same window, so the burn is
driven by the conversation content, not by the window alone.

## Change

The opt-in `backdrop-blur` patch removes blur functions and the dedicated
composer, Tailwind, and presentation thumbnail blur variables from the
upstream stylesheets. Other backdrop effects stay in place. The live result
above used a broader CSS override that disabled all backdrop filters, so the
packaged workaround needs its own runtime measurement.

Enable `linux-performance-workarounds` in the local
`linux-features/features.json`. Run the focused suite with
`CODEX_SIGNED_EXTRACTED_APP` pointing to assets from the verified official
bundle to exercise the composer stylesheet contract.

## Electron argument ordering

The launcher reads `electron-args.d` files as argument text. Mode `0644` is
intentional. The executable-bit check applies to executable hook directories.
Computer Use contributes `--ozone-platform=x11` after the user flag files.
Explicit command-line arguments are appended last.

## Reproducing the measurement

On an isolated app profile, hold the thread, window size, and graphics backend
constant. Sample `VizCompositor` thread CPU and frame rate before and after a
temporary backdrop-filter override. `getComputedStyle(el).backdropFilter`
identifies the affected surfaces, and `document.getAnimations()` helps account
for other visual activity.

## Reporting the graphics backend

`node scripts/diagnostics/graphics-backend.mjs` prints a `graphics:` section
that reports the state the measurement above depends on:

```
graphics:
  drm-devices:card0 renderD128
  gl-renderer:SVGA3D; build: RELEASE;  LLVM;
  gl-renderer-kind:software
  gl-acceleration:no
  gpu-flags:(none)
  backdrop-blur-workaround:applied
```

The probe is a standalone script, not launcher wiring: it starts nothing,
listens on nothing and writes nothing. It runs only when it is asked to.

`gl-renderer-kind` is `software` when the host reports that the renderer is
not accelerated, `hardware` when it reports that it is, and `unknown` when it
reports neither and the name of the renderer is not one the probe recognises.
`gl-acceleration` reports the statement itself (`yes`, `no` or `unknown`), so
the answer and its evidence can be read apart. The statement the host tooling
makes is the evidence: it knows what the driver does, which the name of the
renderer does not. A name is only a fallback, and an unrecognised name is not
guessed in either direction. SVGA3D is reported as unknown without an explicit
acceleration statement, even when its renderer name includes a GPU vendor.
The optional GLX probe has a two-second timeout before it is killed. If it
times out or `glxinfo` is missing, the report continues with the renderer
marked unavailable.

`gpu-flags` lists the GPU-relevant Electron arguments that are actually in
effect, from the feature hooks in `.codex-linux/electron-args.d` and from the
user's `electron-flags.conf`. It is a report, not a change: the probe never
alters the launch arguments.

`backdrop-blur-workaround` reads the patch report in
`.codex-linux/patch-report.json` and reports whether the
`linux-performance-workarounds:backdrop-blur` patch was applied. On a guest
without accelerated 3D this is the measured win, and the probe says so.

Every probe is optional. One that cannot answer reports what it knows and the
report continues.

## The ACP panel's per-poll style recalc

The ACP activity panel polls every 3 s (`POLL_INTERVAL_MS = 3000` in
`linux-features/acp-task-ui/renderer/task-inline.js`). On a collapsed panel
nothing of that poll is on screen: the panel is a closed
`<details data-acp-activity-details>` holding about 1,700 hidden descendants.

Measured in the running renderer over 60 s, the poll rewrote two nodes — the
`<summary>` and one `<span data-acp-info-field>` of the turn diagnostics — and
the rewrite cost a style recalc each time:

| action | style recalc |
|---|---|
| forced flush, no mutation | 0.0 ms |
| recreate the turn diagnostics block | **14.8 ms** |
| patch the field value in place | **0.0 ms** |

The renderer is 86.7% idle over the same window, so this is not JavaScript
cost: it is Blink restyling a subtree that was thrown away and rebuilt with
identical content. The panel now rebuilds that block only when the turn it
names changes.

The rest of the panel's cost is not ours to fix here. The upstream app shell
mounts and unmounts a ~20,000-node conversation panel periodically (observed
node swings of +19,889 and +20,229 inside
`#app-shell-tab-panel-app-shell-tab:2`), which costs 320 ms of script and
400 ms of style in a single second, and every paint of it is CPU work because
the guest rasterises in software. The whole Codex Desktop footprint — the
Electron tree plus the Chrome the computer-use task drives — measures a mean
of 16% of one core with a peak of 293% in one-second bursts.

## Why no backend switch is shipped

The measurements above were taken on a guest that reports
`gpu_compositing: disabled_software` and `rasterization: disabled_software`
with `opengl`, `vulkan`, `webgl` and `webgpu` all `disabled_off`, on an ANGLE
device over VMware SVGA3D with Mesa 25.2.8. The host does expose OpenGL 4.1,
so Chromium falls back to software rasterisation.

Chromium's blocklist is what keeps it there. `--ignore-gpu-blocklist
--enable-gpu-rasterization` moves the guest out of the software path:

| feature | default | with the two flags |
| --- | --- | --- |
| `gpu_compositing` | `disabled_software` | `enabled` |
| `rasterization` | `disabled_software` | `enabled_force` |
| `opengl` | `disabled_off` | `enabled_on` |
| `webgl` / `webgpu` | `disabled_off` | `enabled` |
| `2d_canvas` | `disabled_software` | `enabled` |
| `vulkan` | `disabled_off` | `disabled_off` (no Vulkan on the guest) |

The backend changes, and it is **much slower**. A viewport-sized surface that
repaints every frame, measured on the same page in the same session:

| configuration | frame rate | median frame | p95 frame |
| --- | --- | --- | --- |
| default (software) | **11.9 fps** | 85 ms | 96 ms |
| `--ignore-gpu-blocklist --enable-gpu-rasterization` | **1.4 fps** | 1007 ms | 1608 ms |

The idle frame rate is the same either way (about 58 fps), so the difference
only shows under load. The reason is visible in the driver workarounds
Chromium has to apply once the guest is let through: it disables
`disable_post_sub_buffers_for_onscreen_surfaces`, every timestamp query and
several timer-query extensions, and arms `exit_on_context_lost`. The path
through ANGLE and SVGA3D is a software GL implementation, and every frame
pays a GL round-trip that Chromium's own software rasteriser does not.

So the flags are not shipped. The measured win on this class of guest is
dropping the backdrop blurs, not changing the backend.

The launch arguments that a user can set are unchanged. A guest that wants to
try a different backend can put the flags in
`$XDG_CONFIG_HOME/Codex/electron-flags.conf` and read the result with
`node scripts/diagnostics/graphics-backend.mjs`.
