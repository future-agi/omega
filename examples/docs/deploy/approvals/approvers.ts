// The "Approvals" reference page (deploy/approvals.md), "Who may decide": the `omega init` project's approval step names
// `approvers`, so serve refuses a decision from a caller who is not listed. The deployment token is no listed person, so
// its approve gets 403 `approval_not_allowed` (refusal `APPROVAL_NOT_ALLOWED`), the approval stays pending, and the record
// shows the list in `whoMayDecide.approvers`. Keyless.
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/approvals/approvers.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serveProject, type HttpAnswer } from "./approvals.ts";

type Json = Record<string, unknown>;

/** The step's list, as the page shows it in the approval node's `config`. */
export const APPROVERS = ["release-manager"];

export interface ApproversRun {
  readonly approval: Json;
  readonly refused: HttpAnswer;
  readonly stillPending: boolean;
  readonly serveLog: string;
}

/** Add `approvers` to the approval step of the project's `omega.workflow.json`. */
function nameApprovers(project: string): void {
  const file = join(project, "omega.workflow.json");
  const workflow = JSON.parse(readFileSync(file, "utf8")) as { nodes: { kind?: string; config?: Json }[] };
  for (const node of workflow.nodes) if (node.kind === "approval") node.config = { ...node.config, approvers: APPROVERS };
  writeFileSync(file, `${JSON.stringify(workflow, null, 2)}\n`);
}

export async function main(): Promise<ApproversRun> {
  const served = await serveProject(nameApprovers);
  try {
    const runId = await served.waitingRun("Say hello to the reviewers.");
    const listed = (await served.api(`/studio/v1/approvals?runId=${encodeURIComponent(runId)}`)).body;
    const approval = ((listed.approvals ?? []) as Json[])[0] ?? {};
    const path = `/studio/v1/approvals/${encodeURIComponent(String(approval.id))}`;
    const refused = await served.api(`${path}/decide`, { method: "POST", body: JSON.stringify({ decision: "approve" }) });
    const stillPending = (await served.api(path)).body.status === "pending";
    console.log(`approve by the deployment token: ${refused.status} ${String((refused.body.error as Json | undefined)?.code)}`);
    return { approval, refused, stillPending, serveLog: served.log() };
  } finally {
    await served.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main();
