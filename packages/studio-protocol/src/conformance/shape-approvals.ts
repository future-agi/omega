// The shape suite's approvals pass: the list (filters, a bad filter, a bad limit), the stream, a missing approval, and
// decisions on runs of the first runnable entry with a top-level approval node: refused shapes (400), a deny without a
// reason and a decision outside `allowed` (422), an approve, the same approve again (duplicate), a different decision
// on it (409), and a background decide (202).

import type { StudioShapeApprovalEntry } from "./shape-actions.js";
import type { StudioShapeCall } from "./shape-runs.js";

interface RunBody { readonly id?: string }
interface ListBody { readonly approvals?: Array<{ readonly id: string; readonly status: string }> }

const enc = encodeURIComponent;

export async function exerciseApprovals(
  call: StudioShapeCall, run: { readonly input: unknown }, approval: StudioShapeApprovalEntry | undefined
): Promise<void> {
  await call("GET", "/studio/v1/approvals");
  await call("GET", "/studio/v1/approvals?status=all&limit=5");
  await call("GET", "/studio/v1/approvals?bogus=1");
  await call("GET", "/studio/v1/approvals?limit=0");
  await call("GET", "/studio/v1/approvals/no-such-approval");
  await call("POST", "/studio/v1/approvals/no-such-approval/decide", { body: { decision: "approve" } });
  await call("GET", "/studio/v1/approvals/stream");
  await call("GET", "/studio/v1/approvals/stream", { headers: { "last-event-id": "0" } });
  if (approval === undefined) return;
  const waiting = async () => {
    const started = (await call("POST", "/studio/v1/runs", { body: { entry: approval.entryId, input: run.input } })).body as RunBody | undefined;
    if (started?.id === undefined) return undefined;
    const list = (await call("GET", `/studio/v1/approvals?runId=${enc(started.id)}`)).body as ListBody | undefined;
    return list?.approvals?.find((item) => item.status === "pending")?.id;
  };
  const first = await waiting();
  if (first !== undefined) {
    const path = `/studio/v1/approvals/${enc(first)}`;
    await call("GET", path);
    await call("POST", `${path}/decide`, { body: { decision: "bogus" } });
    await call("POST", `${path}/decide`, { body: { decision: "deny" } });
    await call("POST", `${path}/decide`, { body: { decision: "edit", edits: { shape: true } } });
    const headers = { "idempotency-key": `shape-approval-${first}` };
    await call("POST", `${path}/decide`, { body: { decision: "approve", reason: "shape suite" }, headers });
    await call("POST", `${path}/decide`, { body: { decision: "approve", reason: "shape suite" }, headers });
    await call("POST", `${path}/decide`, { body: { decision: "approve" } });
    await call("POST", `${path}/decide`, { body: { decision: "deny", reason: "shape suite" } });
    await call("GET", path);
  }
  const second = await waiting();
  if (second !== undefined) {
    await call("POST", `/studio/v1/approvals/${enc(second)}/decide`, { headers: { prefer: "respond-async" }, body: { decision: "approve" } });
  }
}
