---
title: "Claude Code contingencies: Witdev SIWC and native Sonnet"
---

# Claude Code contingencies: Witdev SIWC and native Sonnet

Two switches, never both on: the settings route turns one off when the other is turned on
and keeps its stored configuration.

| Switch | Setting                   | Who answers                                    |
| ------ | ------------------------- | ---------------------------------------------- |
| SIWC   | `claudeSiwcContingency`   | GPT models through Witdev SIWC                 |
| Native | `claudeNativeContingency` | the newest Claude Sonnet; Haiku stays on Haiku |

## Native contingency

```json
{ "claudeNativeContingency": { "enabled": false } }
```

While it is on, every Fable, Opus and Sonnet request on the native `claude` provider is
served by the newest Sonnet of the live synced catalog (the static registry is the reserve
for an empty catalog). No model name is stored, so a new Sonnet takes over by itself.
`GET /api/settings` reports the current choice in `claudeNativeContingencyTarget`.

- It applies to every API key. Per-family budget rules and SIWC are skipped for the request.
- Permission gates still use the requested model: a key that blocks a model stays blocked.
- Billing, the key's USD limits and the model echoed to the client stay on the requested model.
- `speed` and a `fallbacks` list are removed, because a Sonnet rejects them. Thinking,
  `tool_choice` and sampling fields follow the served model's own spec.
- Combo availability checks look at the Sonnet that will serve the request.
- Each substitution is logged as `CLAUDE_NATIVE_CONTINGENCY` and audited as
  `routing.claude_native_contingency`.

Code: `src/sse/handlers/chat/claudeNativeContingency.ts`. Tests:
`tests/unit/claude-native-contingency.test.ts`.

## SIWC contingency

The Claude Code provider page has an opt-in **SIWC contingency · Terra latest** switch.
When enabled, authorized Claude Code Opus, Sonnet and Haiku requests use the configured
Witdev Platform Sign in with ChatGPT target. Existing client URLs, model names and tool
executors remain the same. Disabling the switch restores the existing Claude route.

The target is an ordinary encrypted OpenAI-compatible connection to the platform
LiteLLM inference ingress, serving `witdev_siwc/gpt-terra-latest`. The SIWC gateway
resolves that alias against the account's current visible Terra models. OAuth refresh
credentials stay with the single existing SIWC gateway; OM stores only a restricted
LiteLLM virtual key.

Persisted `/api/settings` configuration:

```json
{
  "claudeSiwcContingency": {
    "enabled": false,
    "targetModel": "siwc/witdev_siwc/gpt-terra-latest",
    "connectionId": "<configured-connection-id>"
  }
}
```

Witdev's provisioning command is `scripts/siwc/provision_om_contingency.py` in
`witdev-platform-core`. It registers the target, copies the resolved model's existing
equivalent-price record, tests the connection, and leaves the switch off. The ingress
accepts only inference and model-listing paths; it exposes no LiteLLM management API.

The original request's endpoint, model, blocked/hidden model, connection and quota-scope
authorization still applies. Only the exact operator-configured target is granted as an
internal replacement. Missing or unavailable target configuration fails explicitly.
Existing normalized USD accounting and client model echo use the originally requested
Claude model; logs record the actual SIWC target. Responses carry
`X-OmniRoute-Contingency: claude-siwc`.

Combos defer source Claude availability checks while this switch is active; target
availability is checked during actual dispatch. A depleted source account must not make
the combo skip the SIWC replacement. Explicit combo policy and key admission remain in
force, and SIWC failures must not change Claude's breaker or cooldown state.

Function tools remain client-executed. The SIWC gateway groups them into a collision-free
namespace and preserves names, arguments and call IDs through JSON and streaming turns.
Hosted tools unsupported by SIWC fail explicitly. Tool capability is not a promise of
every provider-specific hosted feature.

Focused coverage lives in `tests/unit/claude-siwc-contingency.test.ts`. The platform's
`scripts/siwc/claude_code_tools_smoke.py` exercises real Claude Code Read, Write, Edit
and Bash calls against a disposable fixture; the operator enables contingency for
that test and restores its prior setting afterward.
