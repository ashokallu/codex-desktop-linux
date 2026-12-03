# How Rosterloom works

OpenAI ships a signed Linux build of its ChatGPT desktop app with Codex. Rosterloom is an independent source-only wrapper, packaging and optional patches around that Linux runtime. You build the preview locally. For example, you can keep working in a Codex chat and use an optional panel to assign a code review to another installed agent. The two sessions can share a project while running under different harnesses and access settings.

**Preview status.** Prior maintainer runs used Ubuntu 24.04 on amd64. Build and launch smoke checks for this exact release are pending. OpenAI also publishes an arm64 package. Rosterloom on arm64 and the inherited packaging recipes for other distributions remain unverified. Nix and NixOS are unsupported in this preview. See the [public release overview](../README.md).

## Who supplies each layer?

| Layer | What you get | Who controls it |
| --- | --- | --- |
| Account and service | Sign-in, model access, responses, hosted tools and cloud execution | OpenAI for its services. An attached provider operates its own service. |
| Linux application | ChatGPT executable, Electron libraries, native modules, locales, Owl resources and bundled tools including Codex, ripgrep and the Code Mode host | OpenAI supplies the compiled payload for each architecture. Rosterloom keeps the upstream binaries, except that the release profile runs a [locally built Codex CLI](#which-codex-cli-runs). |
| Desktop application assets | JavaScript for the Electron main process and renderer, plus UI assets | OpenAI supplies the baseline archive. The local build can amend specific assets through registered patches. |
| Linux integration | Launcher, desktop entry, icon, native signal helper, package metadata and optional updater | The wrapper stages these around the application. A locally produced package has its own identity and provenance. |
| Optional features | UI additions, host services, packaged plugins and hooks | The builder selects features. Specific actions can also require runtime settings, permission or a chat grant. |
| Additional agents | Separate sessions reached through the Agent Client Protocol (ACP) | A local host coordinates selected adapters. Each agent still runs through its own CLI or adapter and provider. |

### From signed repository to local package

The input is OpenAI's official `chatgpt` Debian package for Linux. Codex is part
of that desktop app. The package already contains architecture-specific Linux
executables, Electron libraries and native modules, so the local build starts
with a runnable Linux payload.

| Inside the upstream `.deb` | How Rosterloom uses it |
| --- | --- |
| `debian-binary` and `control.tar.*` | The package format and control fields identify the input. Control data can also contain install scripts. Rosterloom supplies its own packaging and leaves the upstream scripts unexecuted. |
| `data.tar.*` | The filesystem payload contains the ChatGPT executable, bundled Codex CLI, runtime libraries and app resources. The build extracts these files. The release profile replaces the bundled Codex CLI and keeps the original for rollback. |
| `resources/app.asar` within the data payload | Electron loads bundled JavaScript and assets from this archive. Selected patches can modify those files during the build. The ChatGPT executable and hosted services stay upstream. |
| `resources/webview.asar`, when the package has it | A separate archive that holds the `webview` interface files. It is patched and repacked on its own. |

The separate control and data archives make it practical to extract the
official Linux application and build our own launcher and package around it.
[Debian binary package format](https://manpages.debian.org/trixie/dpkg-dev/deb.5.en.html)

1. The resolver checks the pinned repository signing key and verifies OpenAI's signed stable `InRelease` metadata. This authenticates the expected digest of the architecture-specific `Packages` index.
2. The verified index identifies the package, version, architecture, size and SHA-256. The builder checks the package bytes and control fields against the expected values. A locally supplied download goes through verification too. A moving download URL cannot establish that chain. [Package resolver](../scripts/lib/upstream-linux-package.js)
3. The extractor unpacks the data archive, checks the expected application layout under `/usr/lib/chatgpt`, and stages the application tree. It never executes the upstream maintainer scripts or installs OpenAI's APT source as part of this operation. [Data extractor](../scripts/lib/upstream-linux-package.sh)
4. The local build adds its launcher and selected resources, processes the applicable patches, then packaging gives the staged tree a desktop identity and installation layout. The signature authenticates the upstream input. The resulting package also contains locally supplied code and any changed assets. [Build entry point](../install.sh) · [Build and packaging](build-and-packaging.md)

### What a patch actually changes

#### What is inside `app.asar`?

ASAR is Electron's application archive. Electron reads it as a directory when
it loads the application. A packaged Electron app can store its app manifest,
JavaScript entry points, web pages, styles, images and packaged JavaScript
dependencies there. Current upstream packages can split the content in two:
`app.asar` holds the main application and `webview.asar` holds the `webview`
directory. They are distinct files with their own digests. The build extracts
both for patching and writes them back separately. One path the patch engine
checks is `webview/assets/`, where the shipped renderer
bundles contain much of the desktop interface. [Electron ASAR archives](https://www.electronjs.org/docs/latest/tutorial/asar-archives) · [Patch engine](../scripts/patches/engine.js)

Changing a renderer bundle can change what a user sees or what local action a
control calls. That is how changes such as composer controls and ACP session
views can live inside the upstream app. The archive also has a boundary.
Electron can keep files that need real filesystem paths in companion unpacked
resources. The ChatGPT executable, Codex executable and hosted model service are
separate from the renderer assets. Rosterloom keeps the upstream ChatGPT
executable and adds its own local integration around it.

#### Which Codex CLI runs?

The release profile enables `structured-user-decisions` and
`project-codex-skills-only`. Both use one composed CLI, built locally from a
pinned OpenAI source tag with the repository's patches. The build puts it at
`resources/codex`, so the app runs that binary. The original CLI from the signed
package stays at
`.codex-linux/features/structured-user-decisions/codex.upstream` for rollback.
With both features off, the app runs the original CLI. The upstream signature
covers the original, not the local build.
[Composed CLI details](../linux-features/structured-user-decisions/README.md)

The shipped bundle is a deployment artifact. Reading it can explain how a
desktop control is rendered, while the original upstream development tree
and hosted service remain separate.

The build collects required core descriptors and descriptors from enabled features. When neither set requests an ASAR patch, it skips extraction and preserves the official archive byte-for-byte. Otherwise it works on an extracted temporary copy. Descriptors find the owning module by behavior and structure, check that the expected match is sufficiently specific, and report what happened. A marker can identify a change already present. Required mismatches fail the build. A changed archive is repacked, while a report with no changes retains the upstream archive. Upstream can split a module, move a render site or change an event contract without changing what a user sees. A new package therefore needs compatibility checks against its own assets. [Descriptor contract](linux-features-architecture.md) · [Patching entry point](../scripts/patch-linux-window-ui.js)

An empty feature selection alone does **not** promise an unchanged ASAR in this preview. The core registry includes a fix for a reproduced Linux startup hang. It finds the shell-environment module and defers its initial load by one event-loop turn so Chromium initialization finishes before the first child process spawns. Upstream timeout and error handling still apply. A core fix needs a reproduced launch or work blocker and regression coverage, and can retire once upstream resolves the cause. [Core patch record](../scripts/patches/core/README.md)

### How we build and verify a release candidate

Start with the [step-by-step Ubuntu 24.04 guide](build-ubuntu-24.04.md) and the
[build and packaging guide](build-and-packaging.md). A fresh release build
uses the checked-in release profile. Build the pinned CLI and scope gate first.
`make build-app` then verifies the signed input and assembles the app tree.
Record the helper inputs before `make deb` packages the tree for Ubuntu.
Check the resulting package and then test a launch on the target desktop.


### Starting, integrating and updating the app

The shell launcher establishes desktop identity, reads staged feature hooks and forwards arguments to the upstream executable. Desktop entries and icons let the Linux shell find the app. Upstream still implements window lifecycle, single-instance behavior, tray handling and URI dispatch. Native packaging adapts the AppArmor profile to the installed binary path. Wayland and X11 affect which windows a desktop feature can identify or control. These are operating-system interfaces available to a local integrator. The package format confers no rights to upstream source and no authority over remote services. [Launcher template](../launcher/start.sh.template) · [Architecture](architecture.md)

The launcher also preloads a small locally built native library into the Electron main process. On Linux, a child exit raises the SIGCHLD signal. If Chromium replaces libuv's live handler at the wrong time, an exited child can remain unreaped and a Git or shell probe can hang. The guard preserves the live handler for that specific replacement and passes other signal registrations through. This works alongside the shell-startup patch without rewriting the Electron binary. [SIGCHLD guard](../launcher/sigchld-guard/README.md)

For native packages configured with the Rust updater, a systemd user service can check signed upstream metadata and prepare a candidate using the packaged build inputs and saved feature choices. Preparation can happen while the app runs. Installation waits for exit and requests package-manager authorization. The previous managed package is retained for rollback. Checkout builds can be rebuilt from source. [Updater lifecycle](updater.md)

## Three features from build selection to runtime

**Composer statistics.** The feature manifest selects a patch descriptor. It places a stats bar under the agent-thread composer and consumes usage notifications from the app server. A renderer can display a reported token count or compute a rate from observations. A local estimate cannot establish exactly which context a model received or how the provider counted it. [Manifest](../linux-features/composer-stats-bar/feature.json) · [Statistics and measurement](../linux-features/composer-stats-bar/README.md)

**ACP sessions and Activity.** The build stages the host bridge and plugin and patches specific renderer sites. For example, the picker patch distinguishes the shared composer from a Home-only wrapper and uses a marker to recognize the installed change. At runtime the picker collects an agent, model, available effort and access choice. Sending commits a grant for the turn. The plugin requests a child session from the host, which checks the grant and selects the corresponding installed executable and adapter. A missing or superseded grant cannot start that child. Replies and session events feed the Activity view. A saved activity record is history, and live status requires a current session check. The renderer itself has neither shell execution nor credentials. [Picker markers](../linux-features/acp-task-ui/patches/markers.js) · [Session lifecycle](../linux-features/acp-task-ui/README.md) · [ACP client plugin](../plugins/openai-bundled/plugins/acp-client/)

Workspace choice and process access answer different questions. A confined reviewer can read a selected project through a read-only mount. An implementation agent can write to an assigned isolated copy, leaving integration for a later decision. Trusted full-host access retains the user's broader host access even when the nominal project target is read-only. A grant scopes what the coordinator may request. It cannot guarantee what an authorized process or remote provider does with content it receives. [Access and sandbox modes](acp-access-and-sandbox.md)

**Managed Computer Use.** The feature descriptor stages a native backend, host service and plugin integration, and selects desktop-specific UI patches. The trusted adapter in the unified Computer Use plugin reaches the host service through NodeREPL's native-pipe bridge. The host runs the backend outside the Code Mode sandbox while agent JavaScript remains sandboxed. The **Any App** setting enables native access separately from upstream browser access. An action still depends on the available backend, OS permissions, window identity and focus. For example, the feature selects XWayland so protected operations can bind the Community window. A visible control or installed helper alone cannot prove a click reached its target. [Feature descriptor](../linux-features/computer-use-linux/feature.json) · [Bridge implementation and limitations](../linux-features/computer-use-linux/README.md) · [Desktop permissions and operations](linux-computer-use.md)

## Who calls which tools?

The main chat runs in OpenAI’s Codex harness. The optional ACP panel lets
that chat send work to a selected adapter with the access you grant. Each
adapter runs through its installed runtime and provider. Session activity
shows replies and available progress events. See [agent setup](agents/acp-host-checklist-ubuntu-24.md)
and [workspace access](acp-access-and-sandbox.md).

## Feature inventory

Every descriptor defaults to off. The release profile selects a subset for fresh builds. The table describes available source, including internal dependencies and platform-specific modules.

| Area | Tracked features |
| --- | --- |
| Agent sessions and project work | `acp-task-ui`, `agent-workspace`, `automation-extensions`, `filesystem-root-follow-ups`, `live-task-list`, `memory-access`, `multi-terminal-tools-linux`, `project-codex-skills-only`, `structured-user-decisions`, `thread-tools-linux` |
| Composer, conversation and usage displays | `authored-message-visibility`, `chatgpt-dil-markdown-fallback`, `chatgpt-sidebar-separate-history`, `composer-stats-bar`, `fork-sidebar-fallback`, `persistent-status-panel`, `project-group-last-updated-sort`, `project-task-sort`, `reasoning-visibility`, `usage-limit-send-attempt`, `vibe-check-status-bar` |
| Accounts, models and connection settings | `account-switcher`, `api-key-model-visibility`, `api-key-service-tier`, `authenticated-proxy`, `browser-proxy`, `chatgpt-dots-any-country`, `community-profile-isolation`, `copilot-reasoning-effort`, `desktop-custom-providers`, `model-picker-default-presets` |
| Desktop controls and media | `appshots`, `chronicle-skysight`, `computer-use-linux`, `global-dictation`, `global-dictation-gnome`, `read-aloud`, `read-aloud-mcp`, `record-and-replay`, `remote-control-ui`, `remote-mobile-control`, `wayland-global-shortcuts` |
| Shell, windows and presentation | `attention-alerts`, `codex-micro`, `community-features-in-gui-settings`, `desktop-identity`, `desktop-new-window`, `frameless-titlebar`, `omarchy-theme`, `pet-overlay`, `preferred-editor-file-links`, `start-minimized-to-tray`, `tray-usage`, `ui-tweaks` |
| Process, filesystem and compatibility integration | `app-server-main-process`, `directory-only-working-tree-watch`, `flatpak-chrome-native-messaging`, `linux-performance-workarounds`, `mcp-helper-reaper`, `nix-store-bundled-marketplace-permissions`, `node-repl-reaper`, `shallow-repository-watches`, `shared-app-server-socket`, `thorium-chrome-plugin` |

Feature names describe their local integration points. For example, showing a model in a picker cannot grant account access to it. The inherited Nix staging repair in the inventory does not imply preview support for Nix.

## Where the boundary falls

| Question | Boundary in practice |
| --- | --- |
| What does the project deliberately retain? | The upstream Codex execution path for the main chat, the bundled native tools and Electron runtime, and the upstream sign-in and service clients. Rosterloom adds a way to coordinate additional sessions alongside that path. It does not implement a replacement Codex harness. |
| What can change through a compatible interface? | The client can present choices, request a supported model or thinking effort, send supported inputs, and display returned events. The adapter must advertise or implement the operation. A missing effort may leave only the provider default. Images, files and other attachments need a representation that the adapter and provider both accept. An item visible in the originating chat does not establish that another session received or interpreted it. |
| What can the workbench observe? | Local selections, process and session state, and whatever text, tool events, usage or reasoning summaries the runtime exposes. Context estimates and visible summaries cannot reconstruct hidden model state, exact server-side context selection or private reasoning. |
| What lies outside the repository? | Who may sign in, subscription eligibility, quotas and rate limits, service availability, cloud execution infrastructure, model behavior and the service's implementation of protocols, tools and safety checks. A local control can request an operation. The service decides whether and how to fulfill it. |

For example, a Codex session can ask an ACP reviewer to inspect a diff and show its reply in Activity. That demonstrates coordination when the installed route works. It does not make the reviewer a Codex model, reproduce Codex's cloud environment, or guarantee equivalent tools, attachment handling, cancellation or resume across providers. [ACP feature and adapter documentation](../linux-features/acp-task-ui/README.md)

## Source and licenses

Rosterloom publishes its wrapper source, packaging and community-owned extensions under MIT. Included third-party libraries retain their own licenses. The Markdown reply preview, for instance, credits Marked, Mermaid and DOMPurify. OpenAI supplies the desktop runtime separately, and its assets and services remain subject to their respective terms. A publicly downloadable binary and readable JavaScript in an archive do not establish that the entire desktop application is open source. Separate projects with published source, such as Electron or the Codex CLI, have their own scope and licenses. [Wrapper license](../LICENSE) · [Third-party notices](../linux-features/acp-task-ui/markdown-preview/vendor/NOTICE.md) · [Project license statement](../README.md#license)
