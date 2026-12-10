/**
 * A script the approval gate's own pre-run check knows the realm will refuse, as a refusal before any launch.
 *
 * The check is the one that wrote the approval card's network line: {@link readOrchestrationNetworkUses}
 * (orchestration-script-scan.ts) reads a call of fetch, XMLHttpRequest, WebSocket or EventSource in the script text.
 * Nothing else counts here. A script that reaches for the network only at run time (a name the scan does not see)
 * gets the ordinary card, runs, and fails `network_disabled`; that run-time refusal stays as the backstop.
 *
 * The refusal card has no approve action. It is recorded as a refused attempt in the run journal, so `/scripts list`
 * and `/scripts inspect` show a refused run that started no sandbox and no lane.
 */
import { FileOmegaDurableTaskJournalStore, type JsonValue } from "@omega/core";
import {
  newOrchestrationRunId, orchestrationArgsHash, orchestrationJournalPath, orchestrationRunFinalRecord,
  orchestrationRunHeaderRecord, orchestrationScriptHash
} from "./orchestration-script-journal.js";
import { resolveOrchestrationScriptLimits } from "./orchestration-script-limits.js";
import { readOrchestrationNetworkUses } from "./orchestration-script-scan.js";

/** The reason code of the refusal, as the run-time refusal writes it. */
export const ORCHESTRATION_NETWORK_NOT_RUN_REASON = "network_disabled";

/** The sentence the refusal card opens with. */
export const ORCHESTRATION_NETWORK_NOT_RUN_SENTENCE =
  "Not run: this script uses the network and the network is off for scripts. Edit it or ask for a version without network.";

/** The `/scripts list` words of a refused run that was not run. */
export const ORCHESTRATION_NOT_RUN_ROW_TEXT = `not run: ${ORCHESTRATION_NETWORK_NOT_RUN_REASON}`;

/** The words of a run that started and was stopped by the network policy. */
export { ORCHESTRATION_NETWORK_STOPPED_TEXT } from "./orchestration-script-outcome.js";

/** How many uses the refusal names. */
const NAMED_USES = 3;

/**
 * The refusal text for `script`, or undefined when the card's network check reads no network use. Only token
 * names from a closed list and line numbers are added to the sentence; no script text is copied.
 */
export function orchestrationNetworkNotRunText(script: string): string | undefined {
  const uses = readOrchestrationNetworkUses(script);
  if (uses.length === 0) return undefined;
  const named = uses.slice(0, NAMED_USES).map((use) => `${use.token} at line ${use.line}`).join(", ");
  return `${ORCHESTRATION_NETWORK_NOT_RUN_SENTENCE} Found: ${named}${uses.length > NAMED_USES ? ", and more" : ""}.`;
}

/**
 * Records a refused, not-run attempt in the workspace's run journal (one header, one final record, no step). Best
 * effort: a journal that cannot be written does not change the refusal.
 */
export async function recordOrchestrationNetworkNotRun(input: {
  readonly workspaceRoot: string | undefined;
  readonly script: string;
  readonly args: JsonValue | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly text: string;
}): Promise<void> {
  if (input.workspaceRoot === undefined) return;
  try {
    const runId = newOrchestrationRunId();
    const journal = new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(input.workspaceRoot, runId));
    await journal.save(orchestrationRunHeaderRecord({
      runId, attempt: 1, scriptHash: orchestrationScriptHash(input.script), argsHash: orchestrationArgsHash(input.args ?? null),
      limits: resolveOrchestrationScriptLimits(input.env), rosterIds: []
    }));
    await journal.save(orchestrationRunFinalRecord({
      runId, attempt: 1, status: "refused", reason: ORCHESTRATION_NETWORK_NOT_RUN_REASON, error: input.text
    }));
  } catch {
    // The refusal card and the gate's decision do not depend on the record.
  }
}
