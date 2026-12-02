# Thread References Linux Feature

For signed `26.1021.22027`, definitions live in the thread-handoff module and
the group factory lives in host services. Inspection verifies each definition
through its export and the exact imported member used by the factory.

`thread-tools-linux` is an opt-in ChatGPT Community feature for local chat
references in the packaged Codex webview. Current official builds expose
`read_thread` and the other thread tools natively, without the older
`thread_tools` rollout override, so the feature no longer rewrites that group.

Enable it in `linux-features/features.json` before rebuilding:

```json
{
  "enabled": [
    "thread-tools-linux"
  ]
}
```

The `thread-tools-override` descriptor proves the native contract and leaves
the asset byte-identical. It requires:

- unique `create_thread`, `read_thread`, `send_message_to_thread`, and
  `list_projects` tool-name constants, each with one tool definition;
- exactly one app-tool group (the `availableHandoffHosts` /
  `forkThreadEnabled` factory) containing `list_projects` and `read_thread`
  directly and `create_thread`/`send_message_to_thread` through the model
  wrapper; and
- no remaining `thread_tools` key or legacy Statsig gate.

If any part drifts, the descriptor warns and the enabled-feature gate rejects
the build instead of accepting an unproven tool surface.

The existing product boundaries remain in force. Search results are scoped by
the current local workspace roots, the current chat is excluded, and sending a
thread reference still fails with `thread_references_unavailable` when the
active app-server does not advertise `read_thread`.

ChatGPT conversation mentions use a separate source. They may still appear when
the Codex task-reference capability is stale or missing. The previous
resume/composer repairs targeted contracts absent from the current signed
bundle, including their capability-store key. They have been retired rather
than counted as already applied without matching an anchor. Verify an older
resumed task as well as a new task after installation.

Run the focused test:

```bash
node --test linux-features/thread-tools-linux/test.js
```

For a live check, open a local project chat, type `@`, verify the menu says
`Files and chats`, search for a known chat, attach it, and ask Codex to summarize
one concrete detail from that referenced chat.
