# Feature Portfolio Lane

```text
Type: owning advisory lane
Use when: deciding which optional features to enable, disable, pilot, or defer
Owns: public/local catalog comparison, requirements, conflicts, capability
      value, risk, settings, and selection recommendation
Allowed side effects: read-only
Outputs: stable | conditional | pilot | off decision table and acceptance delta
Next lane: feature-development or build-package after owner approval
```

Use both catalogs:

- the public
  [optional-feature matrix](https://github.com/ilysenko/codex-desktop-linux#optional-linux-features);
- every current local `linux-features/*/feature.json` and adjacent README.

After live discovery, read the canonical [feature policy](feature-policy.md)
and reconcile all three surfaces. Unknown catalog IDs are `unclassified`, not
implicitly off. Policy-enabled IDs missing from the live selection are drift,
not automatic removals.

When asked what makes the custom build different or how agents leverage it,
name all four evidence surfaces explicitly: live installed selection, public
matrix, current local manifests and the policy ledger. Distinguish callable
agent capabilities from passive reliability/user-facing features. Callable use
still requires the current task's live capability and the owning skill; policy
selection or package presence never grants it.

The local branch may contain features absent upstream. Account/server rollouts
remain controlled by OpenAI unless a local feature explicitly owns a complete
fail-closed override.

## Decision Criteria

For each candidate record:

- feature ID, source (upstream or local-only), dependency and conflict set;
- user outcome and current requirement;
- runtime/security/privacy/maintenance cost;
- current provider, desktop, package-format, and session requirements;
- build-time descriptors/resources/hooks;
- live post-install smoke and cleanup obligation;
- decision: stable, conditional, pilot, or off; and
- evidence/reopen trigger.

Do not replace the enabled list when adding one feature. Merge deliberately,
validate dependencies/conflicts, and preserve nested settings.

## Current Policy Leads

Discover the installed/current selection live. Historical decisions currently
favor Computer Use, reapers, shallow watches, AppShots, thread/terminal tools,
automation, Chronicle, tray usage, selected UI tweaks, and Attention Alerts.

Treat these as conditional until the named prerequisite is proven:

- API-key model visibility requires an active API-key provider.
- API-key service tier additionally requires a provider request proving the tier
  is honored.
- Agent Workspace introduces another runtime/security boundary.
- Record & Replay requires privacy, exclusion, and retained-evidence design.
- Remote-control features require an explicit current need and threat boundary.
- Directory-only watching conflicts with the selected shallow-watch strategy.
- Dock-icon customization remains `off`. Do not enable it incidentally with
  other UI tweaks. Reopen only when the user explicitly changes this policy and
  accepts the resulting build and post-install acceptance delta.

## Selection Write

Changing `linux-features/features.json` is a local configuration write, not a
build. Obtain authority, edit only that gitignored file, read it back, and stop
unless the same request also authorizes the next lane.
