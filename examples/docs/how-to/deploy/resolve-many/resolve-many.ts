// Resolve workflow approvals together on a local deterministic refund-review project.
// Only waits/approvals at ONE run's waiting checkpoint can be batched, not live tool calls.
import {
  connect, RemoteAgentError, type RemoteAgentClient, type RemoteInterruptsResolved
} from "@omega/sdk";

// Step 1: start the fixture's two parallel refund reviews; no model or money is involved.
export async function startReview(client: RemoteAgentClient) {
  const run = await client.runs.wait({ entry: "refund-review", input: "Review sample refunds." });
  if (run.status !== "waiting") throw new Error("Expected a run waiting for review.");
  return run;
}

// Step 2: list this run's pending interrupts. `pending` counts the whole server, not this filter.
export async function listWaiting(client: RemoteAgentClient, runId: string) {
  const listed = await client.interrupts.list({ status: "pending", runId });
  return {
    ...listed,
    interrupts: [...listed.interrupts].sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  };
}

// Step 3: a valid first item plus a nonexistent second is refused; neither is decided.
// Deliberately exercise this only against the disposable local fixture.
export async function showRefusal(client: RemoteAgentClient, runId: string, validId: string) {
  const before = await listWaiting(client, runId);
  try {
    await client.interrupts.resolveMany([
      { interruptId: validId, decision: "approve" },
      { interruptId: "interrupt-does-not-exist", decision: "approve" }
    ]);
  } catch (error) {
    if (!(error instanceof RemoteAgentError) || error.code !== "invalid_interrupt_batch") {
      throw error;
    }
    const after = await listWaiting(client, runId);
    if (JSON.stringify(after.interrupts) !== JSON.stringify(before.interrupts)) {
      throw new Error("A refused batch changed the waiting list.");
    }
    return { status: error.status, code: error.code, before, after };
  }
  throw new Error("Expected the batch to be refused.");
}

// Step 4: approve one review and reject the other in a single request. Rejection needs a reason.
export async function resolveReviews(
  client: RemoteAgentClient, approveId: string, rejectId: string
) {
  return client.interrupts.resolveMany([
    { interruptId: approveId, decision: "approve" },
    {
      interruptId: rejectId, decision: "reject",
      reason: "The second refund needs an order check."
    }
  ]);
}

// Step 5: the response is { receipts }, not runs. Receipts follow the request's item order.
export function readReceipts(batch: RemoteInterruptsResolved) {
  return batch.receipts.map((receipt) => {
    const detail = receipt.detail;
    if (detail === null || typeof detail !== "object" || Array.isArray(detail)) {
      throw new Error("Expected receipt detail.");
    }
    return {
      id: receipt.id, interruptId: receipt.interruptId,
      decision: detail.decision, reason: detail.reason
    };
  });
}

// Step 6: run the steps against the local fixture and print one credential-free JSON line.
export async function main(
  url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const run = await startReview(client);
  const waiting = await listWaiting(client, run.id);
  const [first, second] = waiting.interrupts;
  if (waiting.interrupts.length !== 2 || first === undefined || second === undefined ||
      first.kind !== "approval" || second.kind !== "approval" ||
      first.checkpointId !== second.checkpointId) {
    throw new Error("Expected two approvals at the same waiting checkpoint.");
  }
  const refused = await showRefusal(client, run.id, first.id);
  const batch = await resolveReviews(client, first.id, second.id);
  const receipts = readReceipts(batch);
  const remaining = await listWaiting(client, run.id);
  const result = { runId: run.id, waiting, refused, batch, receipts, remaining };
  console.log(JSON.stringify(result));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
