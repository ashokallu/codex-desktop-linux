# Attempt Sends After Usage Limit

This optional feature keeps **Send** available in a local Codex thread when
the signed-in ChatGPT account reports exhausted usage. The request still goes
through the normal Codex backend. It can succeed through a separately
authenticated proxy or return the backend's normal error.

The account usage indicator and banners still show the signed-in account's
status. Other composer blocks, such as missing input, policy restrictions, and
an in-progress submission, continue to apply. Cloud tasks and ChatGPT
conversations keep their upstream behavior. This also permits a normal backend
attempt when available credits are not reflected in the desktop's local gate;
it does not change the backend's billing or authorization decisions.

The patch follows the [upstream Linux feature](https://github.com/ilysenko/codex-desktop-linux/tree/cce9dd8844c3e61ba444b01c5e405529a4e790aa/linux-features/usage-limit-send-attempt).

Enable the feature in the gitignored `linux-features/features.json`, then
rebuild the app/package:

```json
{
  "enabled": ["usage-limit-send-attempt"]
}
```

Run `node --test linux-features/usage-limit-send-attempt/test.js` to verify
the patch contract. An `install.sh --inspect` build verifies the current signed
official package.
