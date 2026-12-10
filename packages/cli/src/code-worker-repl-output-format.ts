/**
 * The one-line summaries the code-worker REPL prints for a slash command.
 *
 * Each line is a COMPACT VIEW of a receipt the same turn already carries in full. That makes one
 * rule absolute: the line may only restate what the receipt says. It must never compute a second
 * opinion, and it must never substitute a placid default for a field it failed to find — an
 * operator reading `readiness=unknown; blockers=0` next to a receipt saying `needs_eval` with a
 * blocker is told there is nothing to do, which is worse than being told nothing at all.
 *
 * Extracted from the REPL command so these formatters are directly testable; the REPL owns reading
 * stdin and writing turns, this module owns wording.
 */

import { type JsonObject } from "@omega/core";

/** What a compact line prints when the receipt did not carry the field it summarizes. */
export const CODE_WORKER_REPL_FIELD_MISSING = "unreported" as const;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a status-like string field, distinguishing "absent" from any value it holds. */
function statusText(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : CODE_WORKER_REPL_FIELD_MISSING;
}

/**
 * The readiness verdict and its blockers, read from the SAME place the detailed view renders them.
 *
 * `status` is the verdict (`needs_eval`, `ready`, …) and sits at the top of the brief; `readiness`
 * beside it is a booleans object (`hasEval`, `mailboxFound`, …) that has never had a `status` key.
 * Reading the verdict out of that booleans object is what produced `unknown` for every brief ever
 * rendered. `blockers` is published on the brief, derived from that same status by the same call
 * that fills the case file, so the count here cannot disagree with the verdict beside it.
 */
export function formatCodeWorkerReplBrief(value: JsonObject): string {
  const brief = isJsonObject(value.brief) ? value.brief : value;
  const caseFile = isJsonObject(value.caseFile) ? value.caseFile : undefined;
  const blockers = blockerCount(brief.blockers) ?? blockerCount(caseFile?.blockers);
  return `Brief: readiness=${statusText(brief.status)}; blockers=${blockers ?? CODE_WORKER_REPL_FIELD_MISSING}`;
}

/** The blocker count, or `undefined` when the receipt carried no blocker list to count. */
function blockerCount(value: unknown): number | undefined {
  return Array.isArray(value) ? value.length : undefined;
}

export function formatCodeWorkerReplStatus(value: JsonObject): string {
  const sessions = isJsonObject(value.interactiveSessions) ? Number(value.interactiveSessions.count ?? 0) : 0;
  const mailbox = isJsonObject(value.mailbox) && isJsonObject(value.mailbox.summary) ? value.mailbox.summary : undefined;
  return `Status: ${value.started === true ? "started" : "not started"}; sessions=${sessions}; pending=${Number(mailbox?.pendingCount ?? 0)}; acknowledged=${Number(mailbox?.acknowledgedCount ?? 0)}`;
}

export function formatCodeWorkerReplEval(value: JsonObject): string {
  const evaluation = isJsonObject(value.evaluation) ? value.evaluation : value;
  return `Eval: ${statusText(evaluation.status)} score=${typeof evaluation.score === "number" ? evaluation.score.toFixed(3) : "n/a"}`;
}

export function formatCodeWorkerReplProof(value: JsonObject): string {
  const proof = isJsonObject(value.proof) ? value.proof : value;
  const prototypeReadiness = isJsonObject(value.prototypeReadiness) ? value.prototypeReadiness : undefined;
  return `Proof: ${statusText(proof.status)} readiness=${statusText(proof.readinessStatus)}${prototypeReadiness !== undefined ? ` prototype=${statusText(prototypeReadiness.status)}` : ""}`;
}

/** Format the compact line for one completed REPL slash command. */
export function formatCodeWorkerReplCommandOutput(command: string, value: JsonObject): string {
  if (command === "status") {
    return formatCodeWorkerReplStatus(value);
  }
  if (command === "brief") {
    return formatCodeWorkerReplBrief(value);
  }
  if (command === "eval") {
    return formatCodeWorkerReplEval(value);
  }
  if (command === "proof") {
    return formatCodeWorkerReplProof(value);
  }
  if (command === "fresh") {
    return typeof value.content === "string" ? value.content : "Fresh turn completed.";
  }
  return JSON.stringify(value);
}
