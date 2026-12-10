/**
 * The flags of the commands that refuse an unknown flag through `strict-flags.ts`, as data.
 *
 * Each table lists every flag its command reads, including those of the helpers it hands its arguments
 * to; `strict-flags.test.ts` re-reads the sources and fails when a reader names a flag the table
 * lacks. `omega release` has one generated table per subcommand (`release-flag-table.ts`).
 */
import type { StrictFlagTable } from "./strict-flags.js";

/**
 * `omega run`: `runSpec` in cli-main.ts with `projectRuntimeCapabilities`, `contractPolicyFromArgs`, `resolveBackendProvider`
 * (backend-provider.ts, chat/backend-resolution.ts), the `--mcp` bridge (run-mcp.ts) and run-context-repair-policies.ts.
 */
export const RUN_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega run",
  valueFlags: Object.freeze([
    "--spec",
    "--input",
    "--capabilities",
    "--policy",
    "--contract-policy",
    "--policy-file",
    "--contract-policy-file",
    "--context-store",
    "--context-repair-policy-record-store",
    "--memory-store",
    "--backend",
    "--model",
    "--max-output-tokens",
    "--model-route-policy-store",
    "--mcp",
    "--run-store",
    "--reason", "--retries", "--retry-backoff-ms"
  ]),
  booleanFlags: Object.freeze(["--strict", "--no-route-policy", "--no-context-repair-policy", "--no-learned-skills", "--no-learning", "--durable", "--queued", "--paused", "--json", "--events", "--no-mcp", "--debug"])
});

/** `omega memory list` (memory-command.ts `memoryList` and the store, scope, kind, tag and tenancy readers it calls). */
export const MEMORY_LIST_FLAG_TABLE: StrictFlagTable = Object.freeze({
  command: "omega memory list",
  valueFlags: Object.freeze([
    "--store", "--user", "--project", // OME-1160: chat's names for --owner-id and --workspace-id
    "--owner-id",
    "--user-id",
    "--org-id",
    "--workspace-id",
    "--agent-id",
    "--session-id",
    "--scope",
    "--kind",
    "--kinds",
    "--tag",
    "--tags",
    "--tenancy"
  ]),
  booleanFlags: Object.freeze(["--provenance", "--json"])
});
