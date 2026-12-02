# Codex Apps and the Desktop Apps control

Codex Apps are connected-app integrations. The optional
[custom-provider feature](../linux-features/desktop-custom-providers/README.md)
adds a Desktop Apps switch for their catalog context. It defaults to Apps Off
for new tasks. Turn it on for a task that needs connected apps.

The switch affects the app catalog sent with the task. Your account's
connections remain configured. Tools provided separately through the local
Desktop or a configured MCP server follow their own access settings.
Account eligibility and connector access are controlled by the upstream service.

Start a new task after changing task defaults so the session uses the intended
setting. See the [design decision](adrs/0002-model-agnostic-desktop-apps-control.md).
