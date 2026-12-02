<!-- markdownlint-disable MD013 -->

# Rapid Alpha Lab-First Proof Contract

```text
Type: companion contract
Use when: rapid-alpha diagnosis can test a disputed mechanism outside a full
          ChatGPT Community build
Owns: lab selection, fidelity, executable proof, port gate, and retirement
Does not own: feature architecture, package construction, installation, or
              live feature acceptance
Allowed side effects: one owned disposable lab and its bounded execution under
                      the current diagnosis or feature-development authority
Inputs: exact defect, current hypothesis, production owner/consumer, disputed
        boundary, required environment, and cleanup target
Exit states: mechanism-proved-port-required | hypothesis-rejected |
             desktop-integration-required | blocked
Outputs: secret-safe lab packet, production port map, and exact next proof
```

This contract turns the rapid-alpha lab into an engineering proof, not a toy
reimplementation and not a substitute for the custom Desktop.

## Choose The Smallest Faithful Surface

Use the smallest surface that preserves the exact boundary under dispute:

| Surface | Select when | Typical proof | What it cannot prove |
| --- | --- | --- | --- |
| Logic lab | The uncertainty is a parser, state machine, policy decision, acknowledgement protocol, identity join, or bounded retry independent of Electron and installation | A small executable program drives explicit positive and negative scenarios and exits non-zero on mismatch | Product wiring, package materialization, or live UI behavior |
| System-integration lab | The uncertainty is an OS/library contract that a separate program can exercise through the same real kernel, GNOME, portal, D-Bus, process, PTY, notification, or filesystem interface and equivalent session/permission boundary | A minimal compiled or interpreted program uses the real interface and records the exact event, identity, decision, timeout, and cleanup | ChatGPT-specific ownership, renderer/main routing, plugin registration, or installed payload identity |
| Desktop integration | The decisive behavior depends on official-bundle anchors, Electron main/renderer wiring, task/plugin schema registration, app-specific window or caller identity, generated ASAR/resources, installed launcher/package behavior, the actually loaded extension, or the real TUI/rendered terminal surface | Focused generated-candidate, package, or installed affected-row proof at the owning lane | Nothing narrower may replace this proof |

Use a hybrid route when logic or OS behavior can be proved independently but
the final owner is Desktop-specific: prove the mechanism in the lab, port only
that mechanism, then prove its actual integration in the generated candidate
or installed affected row. Do not force a Desktop rebuild to answer a question
that a faithful lab can reject cheaply. Do not force a simplified lab to answer
a product-identity or packaging question it cannot observe.

Before creating a lab, answer all of these:

1. What one hypothesis will this program accept or reject?
2. Which production boundary does it preserve exactly?
3. Which production boundaries does it intentionally omit?
4. What observable result distinguishes success, rejection, timeout and unsafe
   ambiguity?
5. What later Desktop proof remains mandatory even if the lab succeeds?

If the exact boundary or observable cannot be named, remain in diagnosis. If
the omitted boundary decides the defect, skip the lab or use the hybrid route.

## Disposable Program Contract

During rapid alpha, the lab is an executable experiment, not a new unit-test
suite:

- create one small, owned program in an explicit disposable directory;
- prefer the production language, library, protocol and data shapes for the
  disputed mechanism; when an adapter or model is unavoidable, list every
  assumption it introduces;
- keep one changed variable per run and preserve the exact command, inputs,
  bounded timeout, output, exit status and environment prerequisites;
- exercise the decisive success path and at least one fail-closed, negative or
  timeout path directly from the program;
- make mismatches terminate non-zero instead of relying on visual confidence;
- use fake or synthetic data and never embed credentials, private task text,
  user content, fixed live PIDs, current file descriptors, or machine-specific
  secrets;
- do not add a test framework, production dependency, package artifact, or
  broad suite merely to run the lab; and
- clean only the exact owned lab after its evidence and port map are recorded.

Use the custom repository's owned `tmp/<lab-name>/` when the experiment needs
repo code or repeatable local inspection. Use an explicit `/tmp/<lab-name>`
only when it is repo-independent. Never build inside the running application,
generated candidate, package output, plugin cache, or installed tree.

Record:

```text
Rapid alpha lab packet:
- defect and one hypothesis:
- lab surface: logic | system-integration | hybrid
- production owner and next consumer:
- preserved boundary:
- intentionally omitted boundaries:
- program path and ownership:
- exact direct-run scenarios and bounded commands:
- observed outputs and exit statuses:
- mechanism result: proved | rejected | blocked
- production port map:
- prototype shortcuts forbidden from port:
- remaining Desktop proof:
- cleanup result:
```

Do not replace this packet with a generic statement that a lab or reproducer
will run. A rapid-alpha decision answer must name the concrete synthetic or
real inputs, observable success/fail-closed/timeout results, bounded direct-run
command, restart requirement, production owner/consumer and exact deferred
production tests before another build is chosen.

## Port Gate

Lab success means `mechanism-proved-port-required`; it never means feature
PASS, affected-green, package acceptance, or regression-free.

Before porting:

1. Map each proved lab operation and state transition to its actual production
   owner, caller, consumer, identity and error path.
2. Reinspect the current production source and affected consumers. Production
   evidence wins if it contradicts a lab assumption.
3. Port the smallest proved mechanism. Preserve production authority,
   concurrency, lifecycle, privacy, fail-closed behavior and cleanup contracts.
4. Remove prototype-only shortcuts: hard-coded paths/PIDs/FDs, relaxed identity
   checks, test-only dependencies, unbounded polling, fabricated readiness,
   debug-only side channels, permissive fallback and synthetic consent.
5. Run syntax/format/compile and the smallest existing focused check that can
   reject the port. Then enter only the invalidated candidate/package/affected
   gates required by [feature development](feature-development.md) and the
   active [build policy](build-policy.md).

If the port fails only in the real integration, record the conflicting
boundary and return to diagnosis. Do not keep rebuilding the same hypothesis
or weaken the live acceptance contract to match the lab.

## Strict-Final Convergence

Keep a deferred-test row for each production regression learned from a rapid
lab. During strict final, add the focused production test at the durable owner
for the behavior that must never regress. Do not blindly copy the disposable
program into the test suite. Retain a lab as a supported diagnostic utility
only when it has a named owner, stable interface, documented cleanup and
ongoing value beyond the one alpha defect.
