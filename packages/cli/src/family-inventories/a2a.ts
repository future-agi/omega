import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `a2a` family's command inventory — the ONE list `omega a2a --help` and
 * `omega help --all` both render (OMEGA-QA-021).
 *
 * Lifted verbatim from the family help, which was the fuller and more current of the two:
 * `help --all` advertises itself as "the complete command reference" while carrying its own
 * hand-maintained copy, so it listed fewer commands than the family's own help did, and the two
 * had already drifted on flags. Prose that is not a command line stays in the family help; this
 * file is the command list, and nothing else.
 */
export const A2A_COMMANDS: FamilyCommandInventory = {
  family: "a2a",
  lines: [
  { usage: `omega a2a card-url <https://agent.example>` },
  { usage: `omega a2a extended-card --card <agent-card-url> [--binding json-rpc|legacy-json-rpc|http|legacy-http] [--tenant <id>] [--out extended.agent.json] [--json]` },
  { usage: `omega a2a auth-profile --card <agent-card-url> [--header Authorization="Bearer ..."] [--card-header X-Registry-Key=...] [--auth-policy inspect|enforce] [--json]` },
  { usage: `omega a2a verify-card --card <agent-card-url> --signature-key <kid=public.pem> [--signature-jwks-url <id=https://trust.example/jwks.json>] [--signature-jwks-file <id=trust.jwks.json>] [--signature-trust-provider <id=https://trust.example/jwks.json>] [--signature-secret <kid=value>] [--signature-key-alg <kid=RS256>] [--signature-alg RS256] [--signature-trust-alg RS256] [--signature-trust-kid fx-2027] [--allow-signature-jku] [--allowed-signature-jku-origin https://keys.example.com] [--signature-min-active-keys 2] [--signature-renewal-window-ms 604800000] [--signature-rotation-history .omega/a2a-trust-history.json] [--signature-rotation-alert-plan .omega/a2a-trust-alerts.json] [--signature-rotation-alert-sink file:.omega/a2a-trust-alerts.jsonl] [--signature-rotation-alert-dispatch] [--allowed-signature-alg RS256] [--json]` },
  { usage: `omega a2a send --card <agent-card-url> --input "..." [--card-header X-Registry-Key=...] [--stream] [--trace-out .omega/traces/a2a.json] [--json]` },
  { usage: `omega a2a send --card-file agent-card.json --input "..." [--endpoint https://agent.example/a2a] [--header Authorization="Bearer ..."]` },
  { usage: `omega a2a task get <taskId> --card <agent-card-url> [--history-length 5] [--trace-out .omega/traces/a2a-task.json] [--json]` },
  { usage: `omega a2a task cancel <taskId> --card <agent-card-url> [--json]` },
  { usage: `omega a2a task resubscribe <taskId> --card <agent-card-url> [--json]` },
  { usage: `omega a2a push set <taskId> --callback-url <https://client.example/a2a-push> --card <agent-card-url> [--config-id primary] [--token opaque] [--json]` },
  { usage: `omega a2a push verify-payload --payload-file payload.json --task-id <taskId> [--auth-scheme Bearer --auth-credentials token] [--allow-unauthenticated] [--json]` },
  { usage: `omega a2a push get <taskId> --config-id primary --card <agent-card-url> [--json]` },
  { usage: `omega a2a push list <taskId> --card <agent-card-url> [--json]` },
  { usage: `omega a2a push delete <taskId> --config-id primary --card <agent-card-url> [--json]` },
  ]
};
