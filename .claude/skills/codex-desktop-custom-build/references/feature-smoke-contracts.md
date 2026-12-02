# Feature Smoke Contracts

Named external harnesses in this registry are concrete Desktop acceptance
fixtures only. The consuming repository adapter owns provider invocation,
admission, authentication, spend, and process policy.

This is the canonical integration-level registry used after installation.
Feature-local source behavior, settings, and focused tests remain owned by each
feature's README and test files.

Each contract must provide:

- `id`
- non-empty `prerequisites`
- non-empty `sideEffects`
- non-empty `proof`
- non-empty `cleanup`
- non-empty `blocked`
- `optionalLimitations` as an array

Unknown installed features and malformed or duplicate contracts block a green
acceptance result.

For each newly enabled ID, add one structured contract with all seven fields
above, run deterministic coverage until it passes, and then execute that
feature's live installed-integration smoke as part of exhaustive acceptance.
Focused source tests and package construction never replace the live smoke.
Run independent contracts independently: one failed prerequisite or shared-UI
step blocks only its dependent operations. Continue unrelated exact non-headed
contracts, and preserve one final row per enabled feature ID.

[Incremental alpha acceptance](incremental-alpha-acceptance.md) may use this
registry to order selected open/affected rows. It does not change contract
mechanics or create current proof for a deferred row. `PRIOR_PASS_NOT_RERUN`
and `AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED` are never final acceptance.

When an enabled ID is missing from this registry, the required response names
all seven fields, states that focused/unit/package tests cannot supply the
missing installed-integration contract, keeps feature-local mechanics in the
feature source README/tests, runs deterministic coverage after adding the
contract, and then runs the live smoke. Do not collapse this sequence to
`add a contract`.

```smoke-contracts-json
[
  {
    "id": "desktop-custom-providers",
    "prerequisites": [
      "fresh installed Desktop task with this feature enabled and the exact source/package identity recorded",
      "owner-configured Desktop-only model catalog, provider routing JSON, and private provider environment",
      "explicit authorization and bounded spend for any real provider prompt; separately admitted Codex ACP route"
    ],
    "sideEffects": [
      "open the native effort picker, then its effort/model label and model list; inspect model selection and keyboard behavior",
      "with separate live authority create tasks for the configured DeepSeek, MiMo and MiniMax models plus one OpenAI model, then continue and reopen each",
      "after a separately authorized Desktop restart, reopen a saved custom-model task before selecting another model",
      "inspect normal CLI configuration and exercise one separately authorized OpenAI Codex ACP task"
    ],
    "proof": [
      "the native effort-to-model navigation, slider, model rows, reasoning, speed controls, footer and neighbouring panels retain their current behavior",
      "for an entitled OpenAI model the native lightning control toggles Fast and standard, retains its speed/usage tooltip and sends the selected tier; custom Flash names do not synthesize Fast capability",
      "Desktop app-server launch privately loads owner-only provider key files without leaking their contents or changing normal CLI auth; custom requests do not inherit OpenAI service tier unless explicitly supported",
      "saving Desktop model, effort and Fast preferences leaves shared CLI defaults unchanged; the selections survive a Desktop restart and remote-host settings keep their upstream path",
      "each exact custom model routes to its configured DeepSeek, MiMo or MiniMax provider; OpenAI models retain the existing OpenAI login with no separate provider selector",
      "invalid routing JSON or a missing saved-provider mapping blocks the affected task without provider fallback or a billed prompt",
      "a session-cache opt-in for a provider whose endpoint does not restore stored response state is refused at launch with its measured reason, and no request is ever sent as a linked delta that would drop earlier context",
      "existing tasks retain provider identity through continuation, restart and sidebar listing; remote hosts retain upstream routing",
      "a cold custom-task restore retains its saved model and effort and exposes the native effort slider immediately without selecting an OpenAI model first",
      "MiMo, MiniMax, DeepSeek and QwenCloud reasoning grows visibly before the answer and remains visible after completion and reopen when summary is empty; Kimi and Meta show their own summaries; real summaries take precedence, other models retain their existing display and API replay content is unchanged",
      "configured Muse app-tool exclusions remove only the four recursive Gmail draft/send/forward tools on start, resume and fork; other Gmail actions and other providers retain their inherited policies",
      "normal CLI configuration and auth remain unchanged, and the admitted Codex ACP route still uses OpenAI credentials",
      "no inline key appears in routing JSON, UI, logs or command arguments"
    ],
    "cleanup": [
      "restore only the test-owned routing edits and model choice",
      "retain exact test-task identities and provider-reported usage, clear unsent drafts and close the menu",
      "remove only proved test-owned temporary catalogs and release headed UI access; preserve credentials and normal history"
    ],
    "blocked": [
      "missing installed feature, model catalog, provider credentials, live authorization or required Codex ACP admission",
      "wrong provider, unexpected shared-config/auth mutation, silent fallback, stale prewarm reuse or key disclosure",
      "missing or unusable model-menu states, failed continuation or lost provider history"
    ],
    "optionalLimitations": [
      "offline routing, patch and app-server probes do not establish provider generation, installed acceptance or ACP admission",
      "custom providers require Responses API and supported tools; Flash model naming grants no Fast/service-tier capability"
    ]
  },
  {
    "id": "computer-use-linux",
    "prerequisites": [
      "fresh task",
      "preexisting source task whose live callable schemas are inspected for native create_thread",
      "every coordinator, worker, probe and terminal is bound to the saved Local checkout for this repository on the selected custom branch",
      "a Worktree or another checkout requires an explicit user request",
      "desktop-task-coordination",
      "visible task for headed mutation",
      "native takeover monitor and notification actions",
      "user available for the physical takeover checkpoint"
    ],
    "sideEffects": [
      "read-only doctor/readiness",
      "fail-closed type_text probe with no text backend",
      "fail-closed Enter probe with no key backend",
      "one bounded leased scroll",
      "one native create_thread route probe owned and joined by the parent",
      "one user mouse takeover and native Resume/Keep interaction"
    ],
    "proof": [
      "zero readiness blockers",
      "AT-SPI/window/screenshot/input available",
      "closed purpose required for UI lease",
      "the complete native plane is selected whenever live and the fresh worker records zero legacy calls even when the static quartet is visible",
      "the fresh worker uses native create_thread for one exact owned probe with native task and first-turn evidence and never calls a legacy operation",
      "native creates select environment local and canonical task readback proves this repository checkout before continuation or terminal creation",
      "the saved checkout is on the selected custom branch and every owned terminal uses that exact canonical working directory",
      "a queued client-new-thread receipt is resolved through one bounded public start window into canonical child id, host, first-turn identity and cursor before any read or wait",
      "parent durably rehydrates child id, host and cursor after a turn boundary, waits on at most eight targets, drains simultaneous completions, and receives zero unsolicited callbacks",
      "an old source with incomplete native create/read/wait may use only the complete source-bound quartet to bind one persistent coordinator, which then owns the fresh worker natively",
      "native monitor reports caller authority bound to the exact active lease",
      "a separate caller cannot end, arm, or mutate through the live lease",
      "type_text returns disabled without backend",
      "Enter/Return rejected before backend",
      "before/after viewport movement from one source-checked bounded scroll",
      "the absolute uinput device uses INPUT_PROP_POINTER rather than touchscreen INPUT_PROP_DIRECT classification",
      "pointer arming consumes metadata from the already-held operation guard and never re-enters the lease manager",
      "pause contention releases the pause lock before retrying the lease guard and does not terminate the monitor",
      "one exact authorized focus transition completes without self-triggering takeover",
      "physical or ambiguous user activity, including idle client-window pointer movement, revokes the lease",
      "critical resident native notification explains a backend-owned purpose and is audible on first presentation",
      "Keep/default/dismiss/task answer cannot clear",
      "native Resume clears only the exact pause",
      "app restart after native Resume transfers only from a proven-dead D-Bus caller with matching session, absent pause path, and exact consumed authorization",
      "ui_lease_status reports reconciliation_required instead of available while the extension latch and cleared backend state disagree",
      "an app restart without native Resume never transfers or clears the latch",
      "a persisted exact pause rehydrates after extension restart and restores the native alert/resume path",
      "new lease and fresh state required after resume",
      "no MCP/CLI/D-Bus decision setter exists",
      "installed GNOME extension content matches the accepted package before takeover smoke",
      "loaded extension_contract_version matches the packaged contract and the D-Bus session marker changes after a safe reload",
      "busy, malformed, or ambiguous prelaunch state quarantines Computer Use without preventing ChatGPT startup",
      "extension D-Bus owner matches the current GNOME Shell owner"
    ],
    "cleanup": [
      "release every UI lease",
      "consume no fabricated resume",
      "retain the exact valid coordinator and fresh worker through incremental and final exhaustive acceptance",
      "archive only the exact owned native-route probe after its evidence is read, then prove active absence and exactly one archived entry without filesystem repair",
      "restore the intended task/window",
      "leave no active pause after the user's native Resume and exact clear"
    ],
    "blocked": [
      "missing required backend",
      "native create_thread exists but the legacy fallback is called",
      "a fresh worker calls any legacy operation or does not exercise the native create_thread route",
      "an old source uses the legacy quartet despite a complete native plane or with an incomplete quartet",
      "child sends an unsolicited callback, parent loses a created child after a turn boundary, or parent fails to drain a simultaneous completion",
      "a queued create receipt is treated as a task id, unchanged inventories are repeatedly polled, or relationship_unresolved causes adoption or duplicate creation",
      "a coordinator, worker or probe resolves into a Codex Worktree without an explicit user exception",
      "a task-checkout mismatch is hidden by opening its terminal in another checkout",
      "legacy Bootstrap dispatch_unknown preserves the reservation and routes to diagnosis without retry, adoption, replacement, headed UI, manual creation, or private storage",
      "visible task mismatch",
      "busy/missing/monitor-unbound lease",
      "caller authority unbound or reusable by a separate live caller",
      "successful global text or Enter delivery",
      "successful call without observed movement",
      "pause-lock timeout or lease re-entry blocks protected pointer input",
      "authorized exact focus transition falsely triggers takeover",
      "takeover does not pause",
      "pause clears without native Resume",
      "candidate handover occurs after Resume but before one fresh lease is acquired and released",
      "a restarted app asks the user to repeat an already-consumed native Resume instead of attempting the one exact fresh-lease reconciliation",
      "native notification unavailable",
      "extension restart loses or bypasses the persisted exact pause",
      "new input accepted without fresh lease/state"
    ],
    "optionalLimitations": [
      "the user-accepted bounded residual permits at most one already-committed sequence before takeover observation",
      "a generated app candidate cannot exercise a changed already-loaded GNOME extension without a separately authorized isolated extension lifecycle",
      "that candidate row remains Pending Verification until installed extension parity",
      "unsupported compositor paths remain fail-closed rather than bypassing the protected native monitor"
    ]
  },
  {
    "id": "node-repl-reaper",
    "prerequisites": ["live Node REPL tool", "installed helper path"],
    "sideEffects": ["one documented REPL expression that calls nodeRepl.write(6 * 7)"],
    "proof": ["the tool result contains the written value 42", "helper owned by a live Codex app-server", "exactly one install watchdog"],
    "cleanup": ["do not manufacture an orphan", "retain the owned watchdog"],
    "blocked": ["helper has no live owner", "watchdog missing or duplicated"],
    "optionalLimitations": []
  },
  {
    "id": "mcp-helper-reaper",
    "prerequisites": ["installed binary and lifecycle hooks"],
    "sideEffects": ["dry-run only"],
    "proof": ["cold-start and after-exit hooks", "exactly one SessionStart hook", "all-parent orphan dry-run exits zero without signalling"],
    "cleanup": ["no process is signalled", "no state is changed"],
    "blocked": ["missing hook", "duplicate SessionStart hook", "dry-run error or signal/action"],
    "optionalLimitations": []
  },
  {
    "id": "shallow-repository-watches",
    "prerequisites": ["installed patch markers", "local project task"],
    "sideEffects": ["bounded task navigation and focus round trip"],
    "proof": ["shallow host and Parcel markers", "navigation and focus recovery without Electron stall"],
    "cleanup": ["restore the coordinator task and focus"],
    "blocked": ["UI stall", "failed navigation/focus recovery"],
    "optionalLimitations": ["bounded smoke does not prove every deep filesystem refresh"]
  },
  {
    "id": "appshots",
    "prerequisites": ["fresh visible task", "headed UI lease", "focused window"],
    "sideEffects": [
      "open the composer attachment menu through one exact protected element click",
      "invoke the unique dynamic AppShot row through one exact protected element click",
      "capture one AppShot",
      "open preview through the newly owned thumbnail",
      "close preview through its exact semantic control"
    ],
    "proof": [
      "both protected element clicks return compositor-position and button-delivery acknowledgement",
      "unique dynamic Attach application entry",
      "secret-safe lifecycle reaches start-request, exact focused-window bounds, screenshot-ready, accessibility-ready, and completed",
      "one post-click capture sequence persists only allowlisted metadata in a mode-0600 bounded age/count ring and is removed on app exit",
      "focused-window thumbnail appears before bounded accessibility completion",
      "working Image preview dialog with exact app-owned controls",
      "original task context is restored before exact unsent removal"
    ],
    "cleanup": ["remove unsent attachment", "submit no image", "no owned AppShot temporary directory remains", "release lease"],
    "blocked": ["no unique entry", "missing protected-click acknowledgement", "no native capture lifecycle or thumbnail", "wrong focused window", "unremovable attachment"],
    "optionalLimitations": [
      "capture can fail closed when focused bounds or screenshot backend are unavailable",
      "failed screenshot backends may precede one later successful backend",
      "an unnamed AT-SPI activation no-op is separate from the protected native click path"
    ]
  },
  {
    "id": "thread-tools-linux",
    "prerequisites": [
      "fresh task with native task operations",
      "known source task",
      "dedicated self-owned fresh reference probe whose composer is idle"
    ],
    "sideEffects": [
      "read/list/wait/send structured operations",
      "the probe self-navigates by canonical task ID and uses its own @ picker only after exact caller-visible context"
    ],
    "proof": [
      "exact source task read",
      "stable cursor wait",
      "send/consumption evidence",
      "probe self-navigation and caller-visible match",
      "source task found in the current unified reference picker"
    ],
    "cleanup": ["dismiss picker", "clear composer", "send no composer message", "archive only the exact dedicated probe after its result is joined"],
    "blocked": ["read_thread absent", "items empty without bounded wait", "a user-observed functional picker failure", "thread reference unavailable from native task operations"],
    "optionalLimitations": [
      "Files and folders is a separate attachment action",
      "parent-side navigation before dispatch does not prove the probe will be visible during its own turn",
      "Chromium may expose editable state without AT-SPI Value or EditableText",
      "an absent exact semantic open action or editor leaves only the agent-run literal picker subcheck Pending Verification without global input"
    ]
  },
  {
    "id": "multi-terminal-tools-linux",
    "prerequisites": [
      "fresh task",
      "all nine task-terminal operations",
      "desktop-task-coordination",
      "a repository-owned provider adapter when selected",
      "the selected fixture adapter contract"
    ],
    "sideEffects": [
      "create two activated owned right-panel terminals",
      "launch the selected alternate-screen and line-oriented fixture adapters",
      "after the first same-identity alternate-screen read, immediately deliver exactly one ASCII space to the alternate-screen fixture with no newline as a separate activation seed",
      "give the alternate-screen fixture one bounded 120-second post-seed MCP/TUI prompt-readiness window without requiring quiet",
      "use bounded quiet waits only before line-oriented fixture staging",
      "stage and submit one no-file-change prompt to each"
    ],
    "proof": [
      "exact terminal IDs and native tab proof",
      "the alternate-screen activation seed has delivered=true, is not a model prompt, and preserves the exact terminal ID, start/attach state, and alternate-screen mode",
      "public MCP progress begins after the alternate-screen fixture activation seed while the same exact terminal identity is revalidated",
      "the alternate-screen fixture revalidates exact terminal ID, start/attach state, and mode while its 10-plus MCPs initialize",
      "PID, TTY, and harness logical-session identity are recorded only when the public task-terminal plane exposes them; private process or session discovery is never required",
      "after seed-driven progress and within 120 seconds, public MCP state reaches its maximum or clears after reaching it",
      "the same-identity READY composite exposes an interactive affordance such as Shift+Tab:mode or Ctrl+x:shortcuts",
      "the READY composite has no starting, responding, error, login, trust, approval, or credential modal",
      "a literal model/effort footer is corroborating evidence only; its absence after the deep read is a projection limitation when READY is complete",
      "one explicit at-most-131072-character copied-buffer read runs before ordinary-tail readiness absence is accepted as Pending Verification",
      "line-oriented fixture reaches two consecutive 750 ms unchanged waits within one 30-second deadline before line-oriented staging",
      "line-oriented fixture Signing in progress is treated as transient startup; only a stable actionable credential, trust, or approval prompt is user-owned",
      "delivered=true",
      "the alternate-screen fixture progresses from one delivered prompt through Responding and Worked for to an idle composer; cursor deltas may fragment the sentinel",
      "copied output contains ALT-SCREEN-SMOKE-OK and LINE-SMOKE-OK; a reply first flushed by the required graceful exit is labeled post-exit projection",
      "alternate-screen fixture exits gracefully to the same shell; when its copied output prints a public resume id, capture exactly one",
      "one explicit at-most-131072-character copied-buffer read when alternate-screen completion evidence is absent from the ordinary tail",
      "exact app-owned terminal session identity throughout the operation",
      "no cross-terminal output"
    ],
    "cleanup": ["close only the two created terminal IDs", "empty owned-terminal inventory", "no created alternate-screen/line-oriented fixture process remains"],
    "blocked": [
      "incomplete nine-operation plane",
      "started/attached without tab proof",
      "the alternate-screen fixture seed waits for composer/footer, is not delivered, repeats, becomes a model prompt, lacks public MCP progress, or changes terminal identity",
      "the post-seed READY composite is absent after 120 seconds plus the deep read, or the exact alternate-screen terminal identity changes",
      "line-oriented fixture quiet deadline expires or either terminal closes/detaches/changes ownership",
      "a second terminal_changed occurs after one bounded quiet restage",
      "alternate-screen completion evidence remains absent after the one deep copied-buffer read",
      "submitted without delivered",
      "missing output/session identity",
      "ambiguous ownership"
    ],
    "optionalLimitations": [
      "alternate-screen fixture repainting during MCP startup is expected only for one unchanged exact alternate-screen identity",
      "alternate-screen fixture may expose the composer/footer before the required activation seed; that pre-seed surface is not readiness",
      "missing literal model/effort footer alone is never an alternate-screen fixture product failure when the complete public READY composite is present",
      "separate alternate-screen fixture product failures, public copied-output projection limitations, and agent-procedure failures in the verdict",
      "a reply may appear only after the acceptance-only graceful exit flushes the transcript; this proves response and same-shell lifecycle, not pre-exit projection",
      "Native output may omit PID, TTY, harness-session, or resume IDs; exact app terminal identity, delivery, reply, shell return, isolation, and cleanup remain decisive",
      "manual terminals remain observational unless explicitly selected"
    ]
  },
  {
    "id": "automation-extensions",
    "prerequisites": ["eager automation_update with create/read/delete operations and paused-create persistence"],
    "sideEffects": ["one far-future one-count temporary automation without an anchored start"],
    "proof": ["create result", "requested PAUSED persists as PAUSED with no next run", "exact name/schedule readback", "delete result", "absence after deletion"],
    "cleanup": ["delete only the returned temporary automation ID", "prove its directory/object is absent"],
    "blocked": ["missing safe create/read/delete operation", "requested PAUSED persists as ACTIVE", "write rejection without prescribed safe changed-variable retry", "cleanup uncertainty"],
    "optionalLimitations": []
  },
  {
    "id": "chronicle-skysight",
    "prerequisites": ["chronicle-skysight skill and standalone plugin tools"],
    "sideEffects": ["status first", "doctor second", "no continuous capture"],
    "proof": ["status and doctor respond", "capture remains stopped", "primary AT-SPI/screenshot/window/browser-trace backends reported"],
    "cleanup": ["capture was never started"],
    "blocked": ["status/doctor unavailable", "query unexpectedly starts capture"],
    "optionalLimitations": ["OCR backend_unavailable is an environment limitation reported separately"]
  },
  {
    "id": "tray-usage",
    "prerequisites": [
      "fresh visible coordinator",
      "headed UI lease",
      "tray icon",
      "native task creation for one exact owned background probe"
    ],
    "sideEffects": [
      "read exact baseline count B and Running identity set",
      "create one exact background probe after baseline",
      "retain and close only the shown privacy-minimal activity notification when the count decreases",
      "view the exact completed unread probe after its indicators are observed",
      "open and close the exact Community tray menu"
    ],
    "proof": [
      "exact disabled Codex: N active task(s) menu row",
      "running/recent task rows agree with the count",
      "one generic silent count-increase notification while Community is unfocused",
      "notification delivery is acknowledged only by Electron's show event",
      "notification contains no task title/path/prompt/response",
      "the count decrease emits one close or withdraw for the retained shown notification and the desktop acknowledges closure",
      "no stale notification contributes a launcher increment after return to B",
      "the completed unread probe shows its sidebar dot and the global notification bell before normal viewing",
      "normal viewing of that exact probe clears both unread indicators",
      "best-effort launcher badge result reported separately",
      "an in-task driver proves exact B to B plus 1 to B count and Running-set reconciliation for its one owned probe",
      "with a non-counted public observer, LauncherEntry proves tray-menu-threads-changed is the sole active-task badge writer and emits 0 to 1 to 0",
      "the packaged Electron desktopName is codex-desktop.desktop and no second Linux unread-badge writer races the active count",
      "usage labels when account windows are available"
    ],
    "cleanup": [
      "finish and archive only the exact owned probe when authorized",
      "leave no retained activity or completion notification",
      "close tray menu",
      "release lease",
      "restore coordinator and focus"
    ],
    "blocked": [
      "wrong tray target",
      "count disagrees across the count row and running menu",
      "duplicate or focused-window start notification",
      "notification code reports delivery before the show event",
      "the retained shown notification lacks close or desktop-close acknowledgement on count decrease",
      "private task content in the notification",
      "the count or Running identity set does not return to exact baseline B",
      "the probe's unread dot or global bell is absent before viewing or remains after exact viewing",
      "a counted coordinator is required to prove absolute zero while it remains active",
      "menu cannot open"
    ],
    "optionalLimitations": [
      "GNOME may not expose Electron tray tooltips even when setToolTip succeeds",
      "GNOME may not display Electron's Unity-only numeric launcher badge",
      "absolute zero is Pending Verification for an in-task driver unless a separate non-counted public observer supplies it",
      "when no exact agentic tray target exists, release headed control and use one user-opened menu observation; report agentic targeting separately",
      "absent account rate-limit data makes labels Pending Verification, not feature failure"
    ]
  },
  {
    "id": "remote-control-ui",
    "prerequisites": [
      "fresh visible task with the installed feature enabled",
      "source-bound Settings or Connections navigation",
      "headed UI lease for read-only inspection"
    ],
    "sideEffects": [
      "open the Remote or Connections settings surfaces without changing enrollment, connection, or feature state",
      "inspect the local UI gates and return to the exact source task"
    ],
    "proof": [
      "Remote settings and related Connections UI are reachable on Linux",
      "the UI reports actual upstream/backend state and does not synthesize connected clients, MFA completion, environments, enrollment, or rollout eligibility",
      "navigation remains bound to the exact source task and returns without changing values"
    ],
    "cleanup": [
      "return to the source task",
      "leave every Remote setting, connection, pairing, and enrollment value unchanged",
      "release the headed UI lease"
    ],
    "blocked": [
      "Remote settings remain hidden despite the installed enabled feature",
      "UI visibility fabricates backend or account state",
      "read-only inspection changes a setting, connection, pairing, or enrollment"
    ],
    "optionalLimitations": [
      "server-side account and workspace rollouts remain controlled by OpenAI",
      "visible settings alone do not prove that Linux host enrollment or outbound authorization is accepted"
    ]
  },
  {
    "id": "structured-user-decisions",
    "prerequisites": [
      "fresh authenticated root task with request_user_decision advertised",
      "stable profile, installation, host, task, turn, and auth revision",
      "user available to answer one non-secret blocking input and one version-bound approval"
    ],
    "sideEffects": [
      "present one bounded blocking_input request and one approval request for explicit disposable test artifacts",
      "exercise Give feedback once without granting authority",
      "read only secret-safe journal and Guardian binding metadata"
    ],
    "proof": [
      "the tool is absent from non-root tasks and present only when both runtime gates are enabled",
      "blocking_input returns only the user's exact non-secret answer or selected option without a default or timeout answer",
      "approval binds the exact mode, decision id, version, artifact digest, prompt, profile, installation, host, task, turn, call, and auth revision",
      "Give feedback returns a typed feedback disposition, grants no authority, and requires a fresh version before a later approval",
      "only an exact approved binding enters Guardian evidence; decline, cancellation, malformed input, identity drift, journal conflict, or corruption never grants authority",
      "native questions remain human-readable while binding metadata stays out of their visible prompt",
      "journal records are private, bounded, durable, immutable after resolution, and contain digests instead of prompt or artifact contents"
    ],
    "cleanup": [
      "use disposable non-secret test artifacts only",
      "leave no pending native decision dialog",
      "retain the private journal under its bounded lifecycle instead of deleting authority evidence"
    ],
    "blocked": [
      "tool is exposed to a non-root task or without both runtime gates",
      "a default, timeout, dismissal, feedback, decline, cancellation, or malformed response grants authority",
      "returned binding differs from the exact request or current authenticated identity",
      "journal ownership, permissions, locking, durability, corruption, or quarantine state is unsafe or ambiguous",
      "prompt, artifact, answer, credential, token, or other secret content reaches diagnostic logs or digest-only journal fields"
    ],
    "optionalLimitations": [
      "the current local alpha does not establish strict-final hardening, distribution, shared deployment, or consequential reliance",
      "free-text blocking input is restricted to non-secret content because task history and the private journal retain the response"
    ]
  },
  {
    "id": "remote-mobile-control",
    "prerequisites": [
      "fresh installed task with computer-use-linux and remote-mobile-control enabled",
      "user explicitly available to own account authorization, pairing, trust, and revocation actions",
      "one exact local Remote host identity",
      "read-only access to storage-backend and launcher ownership diagnostics without exposing key material"
    ],
    "sideEffects": [
      "inspect one exact app-server owner and local Remote status before pairing",
      "with separate current user authorization, enroll or pair one exact test device and exercise one bounded mobile-host or outbound-control flow",
      "revoke only the exact test enrollment after evidence is captured"
    ],
    "proof": [
      "exactly one native Desktop app-server or one declarative proxy owner serves Remote Control",
      "device-key storage uses gnome_libsecret or a named kwallet backend when available, otherwise reports the weaker file_0600 fallback without claiming keychain equivalence",
      "the private key directory is mode 0700 and its bounded key file is mode 0600 without logging or displaying private key, ciphertext, signature, or token material",
      "mobile-host, outbound-control, and Remote SSH routing stay distinct and enabling the local host does not enable or overwrite another host",
      "actual account eligibility, pairing, connection convergence, and requested control direction are observed rather than inferred",
      "conversation hydration and terminal-state recovery are observed rather than inferred from UI or patch markers",
      "the bundled official Codex executable owns the native fallback and no second CLI, shell PATH link, or competing daemon is introduced",
      "Browser Use is reported available only when the local Chrome plugin and native host are healthy"
    ],
    "cleanup": [
      "revoke only the exact test device or client enrollment under current user authority",
      "prove the test connection is absent while unrelated hosts and Remote SSH entries are unchanged",
      "leave one intended app-server owner and no duplicate daemon",
      "retain device-key material unless the user separately authorizes its exact removal after revocation"
    ],
    "blocked": [
      "account or workspace rollout does not permit the requested Remote operation",
      "user-owned authorization, pairing, trust, or revocation is unavailable",
      "app-server ownership is missing, duplicated, or ambiguous",
      "unsafe key ownership, permissions, file type, schema, size, migration, or storage-backend evidence",
      "one topology enables, disables, overwrites, or reads status from another host class",
      "test enrollment cannot be revoked or its cleanup state is uncertain"
    ],
    "optionalLimitations": [
      "Linux is not an officially supported Remote host",
      "file_0600 protects keys only with ordinary user permissions and is not equivalent to a desktop keychain or macOS Secure Enclave",
      "OpenAI may reject Linux enrollment or outbound authorization server-side",
      "live installed acceptance requires a real eligible account and user-owned mobile or remote device"
    ]
  },
  {
    "id": "ui-tweaks",
    "prerequisites": ["visible fresh task", "effective installed feature settings", "headed UI lease", "source-bound task-settings desktop context for /settings and /settings/*"],
    "sideEffects": ["read sidebar, model picker, effort menu, Settings, and Home without changing values"],
    "proof": [
      "configured project-name style",
      "advanced inline model list",
      "dynamic supported reasoning efforts",
      "English effort labels",
      "Suggested Prompts setting and generated Home path",
      "Settings remains bound to the exact source task while task-settings is never accepted as a created-task route",
      "disabled Dock control remains absent"
    ],
    "cleanup": ["return to coordinator", "no setting changed", "no draft submitted", "release leases"],
    "blocked": ["configured enabled tweak absent", "disabled tweak unexpectedly exposed", "state changed during read"],
    "optionalLimitations": []
  },
  {
    "id": "acp-task-ui",
    "prerequisites": [
      "fresh installed Home/new-task and established-task views on the exact saved Local checkout and selected branch",
      "caller-bound headed UI access and exact installed source, feature, host, adapter, and admission identities",
      "host reports Claude Code read-only eligibility only after its pinned runtime admission; owner explicitly selects its live model and effort before a bounded billed call"
    ],
    "sideEffects": [
      "inspect the Codex Home/new-task ACP entry before a canonical task ID, then an established task's ACP entry beside Share",
      "with no agent selected, submit one ordinary Codex prompt and confirm no ACP child or provider call; then explicitly select Claude and inspect model and effort",
      "owner initiates one bounded read-only Claude child, one follow-up on its exact child ID, and one separately bounded read-only child cancelled during active work",
      "inspect but do not send to the current-branch or isolated-worktree targets or any disabled candidate; clear drafts and close the panel"
    ],
    "proof": [
      "the Codex Home/new-task ACP entry opens an informational panel before a canonical ID, with history and direct send disabled; it remains available on a pending local task and becomes task-bound after canonical ID resolution",
      "a fresh post-install task exposes model_id and effort_id on acp_send_child_task, complete-reply dependency guidance and independent fan-out; old never-hold-the-turn-open guidance or missing selectors rejects runtime acceptance even when repository tests pass",
      "fresh-task acp_get_turn_grant matches every owner-selected agent/model/effort tuple; a refusal despite selection is an unresolved defect, not proof of deselection; multiple pairs for one harness remain separately bound in dispatch and readback",
      "the established task shows ACP beside the original usable Share action; panel opens without freezing or covering unrelated controls, focuses its heading, and Close or Escape returns focus to the exact opener",
      "composer and panel show one task-scoped next-turn selection; opening either surface, switching tasks, submitting, or revoking never silently resets or transfers another task's selection",
      "Claude is selectable only when host admission, expected and installed versions, and fresh model/effort options match; unavailable or mismatched state disables its checkbox with an exact reason",
      "every route without a matching signed record appears only as a disabled candidate row with a specific version or unmet-admission reason; Google Antigravity reports model-discovery-required until their first Refresh models and becomes selectable only with a fresh catalog, and AGY's status line names the owner terminal Connect action, never a URL or Desktop button",
      "no selection gives Codex no ACP access for that turn and makes no ACP child or provider call; selecting Claude grants only that turn's exact model/effort and never auto-dispatches a child",
      "a read-only direct send creates one host-minted stable child ID; the visible central ACP activity and expandable child view identify caller route, agent, exact stored prompt, observed stages, status, model/effort, response, and provider-reported cost or an honest not-reported value",
      "a follow-up is visibly enabled for the loaded child and preserves the same child ID; its new prompt and reply appear in the expandable activity without a duplicate child",
      "active cancellation stops the exact running read-only child and its provider process, reaches a reconciled terminal state, and produces no continuing output or orphan process",
      "transport optics distinguish local prompt write from agent receipt; missing cost, model, or delivery evidence is labelled not reported or unconfirmed rather than fabricated",
      "current-branch shows its warning and acknowledgement gate but no unadmitted write target can send; no branch, worktree, or project file is changed by this smoke"
    ],
    "cleanup": [
      "cancel only the exact test child while it is actively working and confirm process teardown; leave the completed follow-up child history intact",
      "clear unsent drafts and direct-branch acknowledgement, revoke the test turn's ACP access, close the panel, and release headed UI access",
      "retain provider-reported cost and exact child IDs as task evidence without writing project files"
    ],
    "blocked": [
      "ACP entry is absent on Codex Home/new/pending/established task, the Share action is displaced, or opening/closing the panel freezes or overlays unrelated controls",
      "send or history is enabled without a canonical task ID, or a disconnected bridge is presented as healthy",
      "selection resets across composer/panel, leaks across tasks, survives an empty-selection turn as access, or dispatches an unselected agent",
      "Claude is selectable with a stale admission or model/effort mismatch; any other candidate is selectable without its own admission",
      "direct send, follow-up, central activity, child identity, status, cost label, or cancellation conflicts with host readback or hides a provider action",
      "a write target sends without its separate admission and acknowledgement, or any branch/worktree/project file changes during read-only smoke"
    ],
    "optionalLimitations": [
      "source, package, and installed presence alone leave every headed behavior Pending Verification until this owner-run smoke succeeds",
      "one route's read-only success admits no other route: Claude, Codex, Grok, Pi, OpenCode, and AGY each hold their own revision-bound record, and isolated-worktree or direct-branch writing needs separate proof",
      "AGY permission decisions are bound to the observed call and its mounted target; verify tool behavior against the installed runtime"
    ]
  },
  {
    "id": "attention-alerts",
    "prerequisites": [
      "one fresh coordinator with live request_user_input",
      "one fresh authenticated root task with request_user_decision advertised",
      "one exact owned completion probe",
      "notifications and audio output available"
    ],
    "sideEffects": [
      "one foreground question resolved immediately by the user",
      "one audible background question",
      "one measured pending interval of at least 170 seconds",
      "one exact background task completion"
    ],
    "proof": [
      "foreground question starts the audible episode despite native notification suppression",
      "one blocking request_user_decision starts the same question episode, remains needs-input without a default, and resolves only from the native answer",
      "the user's foreground answer stops the exact episode before the next pulse",
      "background question emits exactly thirty pulses at one-second cadence and does not repeat without a new event",
      "request remains pending beyond 170 seconds",
      "no empty/default answer",
      "one unacknowledged completion transition emits exactly thirty pulses, or its native acknowledgement stops the episode early",
      "one Community-local key-down acknowledges and stops every active task-outcome episode before the next pulse without reading or retaining the key value",
      "the same Community-local key-down does not stop a pending question or approval episode",
      "duplicate and concurrent events share one non-overlapping player loop",
      "default all mode sounds for a valid deduplicated turn-complete ID even when status metadata is absent",
      "category-specific modes reject absent or mismatched status",
      "source/package tests prove closed outcomes, cadence, cancellation, dedupe, expiry and capacity bounds",
      "invalid task-sound mode fails closed independently of the attention mode",
      "no notification text or event identity reaches the sound player, logs, or persistence"
    ],
    "cleanup": [
      "resolve only from the user's answer",
      "archive only exactly owned completed probes when authorized",
      "leave no duplicate native notification"
    ],
    "blocked": [
      "a live foreground or background request_user_input exists but does not produce the audible episode",
      "auto-resolution before threshold",
      "missing, overlapping, repeated, or incorrectly bounded pulses",
      "user resolution leaves the exact question episode sounding",
      "Community keyboard activity leaves an active task-outcome episode sounding or silences a pending question or approval episode",
      "no user sound observation",
      "question/approval behavior changes when outcome mode changes",
      "transition or notification content reaches the player/log/persistence"
    ],
    "optionalLimitations": [
      "a delegated child may lack request_user_input; that is an external environment limitation and leaves the question subcheck Pending Verification rather than failing the feature",
      "live failure/cancellation sound is Pending without a safe exact native producer"
    ]
  }
]
```
