# Privacy And Secrets

## Privacy And Secrets

- **Lane ID:** `privacy-and-secrets`
- **Type:** first-order decision gate
- **Use:** input, output, command, artifact, transfer, or evidence may expose
machine-private, credential, personal, or regulated data.
- **Skip:** the data is demonstrably public or repository-internal and the
planned transport remains within that class.
- **Owner:** parent for minimization; source/target specialist for scoped
collection; security/credential owner for remediation when separately
authorized.
- **Does not own:** secret rotation, account access, public disclosure, or broad
scanning.
- **Allowed effects:** classify and minimize; collect only named non-secret fields;
store sensitive raw evidence only in an exact protected run-owned location when
necessary and authorized.
- **Inputs:** data class, exact fields, purpose, source, consumer, transport,
storage, retention, redaction, cleanup owner, and exposure response.
- **Exit:** collection/transport is minimized and safe, stops, or exposure is
contained and reported without echoing values.
- **Output:** privacy record with data class, bounded fields, redactions, artifact
location class, retention, and unresolved risk.
- **Re-enter:** data class, consumer, transport, storage, or exposure status
changes.

Classify as public, repository-internal, machine-private, credential, personal,
or regulated. Prefer commands that return names, status, counts, or digests.
Never print tokens, cookies, private keys, full auth headers, passwords,
credential-store contents, or sensitive environment dumps.

Do not copy sensitive raw evidence into source control, prompts, public
comments, logs, fixtures, snapshots, or handoffs. If exposure may have
occurred, stop normal work, avoid repeating the value, preserve only safe
metadata, and name the affected surface. Any rotation or external remediation
requires exact authority.

An absence claim covers only the configured scan. Beyond that boundary use
`Pending Verification` and name the smallest safe evidence that would resolve
it.
