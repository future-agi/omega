import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `runtime-adapter` family's command inventory — the ONE list `omega runtime-adapter --help` and
 * `omega help --all` both render (OMEGA-QA-021).
 *
 * Lifted verbatim from the family help, which was the fuller and more current of the two:
 * `help --all` advertises itself as "the complete command reference" while carrying its own
 * hand-maintained copy, so it listed fewer commands than the family's own help did, and the two
 * had already drifted on flags. Prose that is not a command line stays in the family help; this
 * file is the command list, and nothing else.
 */
export const RUNTIME_ADAPTER_COMMANDS: FamilyCommandInventory = {
  family: "runtime-adapter",
  lines: [
  { usage: `omega runtime-adapter save <manifest.json> [--store .omega/runtime-adapters.json] [--source builder] [--tag workflow] [--json]` },
  { usage: `omega runtime-adapter admit <workflow-provider-kit.json> [--store .omega/runtime-adapters.json] [--proof-store .omega/proof-receipts.json] [--release-evidence-out release.json] [--json]` },
  { usage: `omega runtime-adapter list [--store .omega/runtime-adapters.json] [--adapter-id id] [--kind workflow_runtime] [--protocol a2a] [--capability workflow_run] [--json]` },
  { usage: `omega runtime-adapter get <recordId|adapterId> [--store .omega/runtime-adapters.json] [--json]` },
  { usage: `omega runtime-adapter check <manifest.json|adapterId> [--required-capability rollback] [--required-protocol a2a] [--resolved-credential-ref credential:id] [--resolved-secret-ref secret:id] [--required-evidence-ref trace:smoke] [--resolved-evidence-ref trace:smoke] [--rollback-ref rollback:id] [--save] [--json]` },
  { usage: `omega runtime-adapter readiness-list [--store .omega/runtime-adapters.json] [--adapter-id id] [--status ready|review_required|blocked] [--ready true] [--json]` },
  { usage: `omega runtime-adapter readiness-get <recordId> [--store .omega/runtime-adapters.json] [--json]` },
  { usage: `omega runtime-adapter readiness-latest <adapterId> [--store .omega/runtime-adapters.json] [--json]` },
  { usage: `omega runtime-adapter review <adapterId> --status proposed|accepted|rejected|promoted|retired [--reason text] [--evidence-ref trace:id] [--readiness-ref record:id] [--rollback-ref rollback:id] [--json]` },
  { usage: `omega runtime-adapter promote|accept|reject|retire <adapterId> [--reason text] [--evidence-ref trace:id] [--json]` },
  { usage: `omega runtime-adapter lifecycle-list [--adapter-id id] [--status promoted|retired] [--json]` },
  { usage: `omega runtime-adapter lifecycle-get <recordId> [--json]` },
  { usage: `omega runtime-adapter lifecycle-latest <adapterId> [--json]` },
  { usage: `omega runtime-adapter invoke <adapterId> --objective "..." [--operation workflow_run] [--input text|--input-file input.txt] [--endpoint https://runtime.example/run] [--resolve-credentials] [--credential-env-prefix OMEGA_] [--credential-provider-url https://secrets.example/resolve] [--allow-unready] [--json]` },
  { usage: `omega runtime-adapter invocation-list [--store .omega/runtime-adapters.json] [--adapter-id id] [--invocation-id id] [--operation workflow_run] [--status succeeded] [--json]` },
  { usage: `omega runtime-adapter invocation-update <recordId|invocationId> --status running|succeeded|failed [--output text|--output-file output.txt] [--trace-ref trace:id] [--artifact-ref artifact:id] [--json]` },
  { usage: `omega runtime-adapter invocation-poll <recordId|invocationId> [--status-endpoint https://runtime.example/status/{invocationId}] [--method GET|POST] [--resolve-credentials] [--json]` },
  { usage: `omega runtime-adapter invocation-get <recordId|invocationId> [--store .omega/runtime-adapters.json] [--json]` },
  { usage: `omega runtime-adapter invocation-latest <adapterId> [--store .omega/runtime-adapters.json] [--json]` },
  ]
};
