import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { FailureCard } from "../failure/FailureCard.js";
import { GatewayEvidencePanel, GatewayEvidenceRows } from "./GatewayEvidence.js";
import { foldGatewayEvidence, type GatewayEvidenceRow } from "./gateway-evidence.js";

// GWEV-R4-SOL-01 and GWEV-R4-SOL-02 on the display side. A step-only row has no runtime run id, model or turn (null),
// and the panels must show it under its node whichever side of workflow.failed it arrives on.
const f = vi.hoisted(() => ({ rows: [] as readonly GatewayEvidenceRow[] }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: { api: { streamRun: vi.fn() } } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("./useGatewayEvidence.js", () => ({ useGatewayEvidence: () => ({ failed: false, rows: f.rows }) }));
beforeEach(() => { f.rows = []; });

const ulid = "01ARZ3NDEKTSV4RRFFQ69G5FAV", other = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const evidence = { dispatched: false, gatewayRequestId: ulid, clientRequestId: "client-step-demo" };
const stepRequest = { requestKey: JSON.stringify(["gateway", ulid]), callId: "step_call", executionId: "execution", runtimeRunId: null, model: null, turn: null,
  phase: "final", evidence };
const modelRequest = { requestKey: "http-a", callId: "call-a", executionId: "execution", runtimeRunId: "runtime", model: "demo", turn: 0, phase: "final",
  evidence: { dispatched: true, gatewayRequestId: other, clientRequestId: "client-demo-a" } };
const envelope = { timestamp: "2026-11-06T00:00:00Z", workflowId: "workflow", workflowRunId: "execution", traceId: "trace" };
const gateway = (row: object = stepRequest, nodeId = "draft") => ({ ...envelope, nodeId, kind: "studio.model.gateway", metadata: { gatewayRequest: row } });
const failed = { ...envelope, nodeId: "draft", kind: "workflow.failed", error: "synthetic failure" };
const stepRow: GatewayEvidenceRow = { runId: "run", nodeId: "draft", sequence: 1, request: stepRequest as GatewayEvidenceRow["request"] };

describe("fold of a step-only row on either side of workflow.failed", () => {
  it("shows the row under its node whether workflow.failed arrives before or after it", () => {
    const after = foldGatewayEvidence(foldGatewayEvidence([], "run", failed, 1), "run", gateway(), 2);
    const before = foldGatewayEvidence(foldGatewayEvidence([], "run", gateway(), 1), "run", failed, 2);
    for (const rows of [after, before]) {
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ runId: "run", nodeId: "draft", request: stepRequest });
    }
    expect(after.map((row) => [row.nodeId, row.request])).toEqual(before.map((row) => [row.nodeId, row.request]));
  });
  it("workflow.failed never changes the rows, and a replayed row is idempotent", () => {
    const rows = foldGatewayEvidence([], "run", gateway(), 1);
    expect(rows).toHaveLength(1);
    expect(foldGatewayEvidence(rows, "run", failed, 2)).toBe(rows);
    expect(foldGatewayEvidence(rows, "run", gateway(), 3)).toBe(rows);
  });
  it("keeps a step-only row and a model row separate, each under its own node", () => {
    let rows = foldGatewayEvidence([], "run", gateway(), 1);
    rows = foldGatewayEvidence(rows, "run", gateway(modelRequest, "other-node"), 2);
    expect(rows.map((row) => [row.nodeId, row.request.requestKey])).toEqual([["draft", stepRequest.requestKey], ["other-node", "http-a"]]);
  });
  it("upgrades a pending row with null identity once, and refuses an upgrade that changes the identity", () => {
    const pending = foldGatewayEvidence([], "run", gateway({ ...stepRequest, phase: "pending" }), 1);
    expect(pending).toHaveLength(1);
    expect(foldGatewayEvidence(pending, "run", gateway({ ...stepRequest, runtimeRunId: "someone-else" }), 2)).toBe(pending);
    const final = foldGatewayEvidence(pending, "run", gateway(), 3);
    expect(final[0]).toMatchObject({ sequence: 1, request: { phase: "final", evidence: { dispatched: false, gatewayRequestId: ulid } } });
    expect(foldGatewayEvidence(final, "run", gateway({ ...stepRequest, evidence: { dispatched: true } }), 4)).toBe(final);
  });
});

describe("rows with a missing model, turn or runtime id render plainly", () => {
  it("says the model is unknown, shows no turn, and keeps the node and the evidence", () => {
    const html = renderToStaticMarkup(<GatewayEvidenceRows rows={[stepRow]} />);
    expect(html).toContain("Request 1 · Model unknown · node draft");
    expect(html).not.toMatch(/turn/i);
    expect(html).toContain("<dd>unknown</dd>");
    expect(html).toContain("Provider request attempted: no");
    expect(html).toContain(`Gateway request ${ulid}`);
    expect(html).toContain("Your request id client-step-demo");
    expect(html).not.toMatch(/null|undefined/);
  });
  it.each<[string, Partial<GatewayEvidenceRow["request"]>, string]>([
    ["a missing model with a turn", { model: null, turn: 0 }, "Request 1 · Model unknown · turn 0 · node draft"],
    ["a model without a turn", { model: "demo", turn: null }, "Request 1 · demo · node draft"],
    ["a complete old row", { model: "demo", turn: 0, runtimeRunId: "runtime" }, "Request 1 · demo · turn 0 · node draft"]
  ])("%s", (_name, patch, line) => {
    const html = renderToStaticMarkup(<GatewayEvidenceRows rows={[{ ...stepRow, request: { ...stepRow.request, ...patch } }]} />);
    expect(html).toContain(line);
    if ("runtimeRunId" in patch) expect(html).toContain("<dd>runtime</dd>");
  });
  it("numbers rows across nodes the same way as before", () => {
    const html = renderToStaticMarkup(<GatewayEvidenceRows rows={[stepRow, { ...stepRow, nodeId: "other-node", request: modelRequest as GatewayEvidenceRow["request"] }]} />);
    expect(html).toContain("Request 1 · Model unknown · node draft");
    expect(html).toContain("Request 2 · demo · turn 0 · node other-node");
  });
});

describe("panels show a step-only row for its node", () => {
  const rows = (): readonly GatewayEvidenceRow[] => {
    let next = foldGatewayEvidence([], "historical-run", gateway(stepRequest, "draft"), 1);
    next = foldGatewayEvidence(next, "historical-run", gateway({ ...modelRequest, requestKey: "http-other" }, "another-node"), 2);
    return next;
  };
  it("the node panel lists only that node's rows, including the step-only row", () => {
    f.rows = rows();
    const html = renderToStaticMarkup(<GatewayEvidencePanel runId="historical-run" nodeId="draft" />);
    expect(html).toContain("Requests recorded for this node");
    expect(html).toContain("Request 1 · Model unknown · node draft");
    expect(html).not.toContain("another-node");
  });
  it("the run panel lists every node's rows", () => {
    f.rows = rows();
    const html = renderToStaticMarkup(<GatewayEvidencePanel runId="historical-run" />);
    expect(html).toContain("Requests recorded for this run");
    expect(html).toContain("node draft");
    expect(html).toContain("node another-node");
  });
  // The error panel of the failed node, with the evidence frame replayed on either side of workflow.failed.
  it.each<[string, readonly object[]]>([
    ["before", [gateway(), failed]],
    ["after", [failed, gateway()]]
  ])("the failure card shows the row when the evidence is replayed %s workflow.failed", (_order, events) => {
    f.rows = events.reduce<readonly GatewayEvidenceRow[]>((state, event, index) => foldGatewayEvidence(state, "historical-run", JSON.parse(JSON.stringify(event)), index + 1), []);
    const html = renderToStaticMarkup(<FailureCard runId="historical-run" view={{ entryId: "entry", steps: [], checkpoints: [] } as unknown as StudioRunView}
      agent="Demo" failed={{ nodeId: "draft", nodeKind: "agent", error: "managed_model_unpriced", attempts: 1, declared: 1, step: 1,
        input: undefined, durationMs: 1 }} title={(id) => id} canRetry={false} primary={false} onRetried={vi.fn()} />);
    expect(html).toContain("Requests recorded for this node");
    expect(html).toContain("Model unknown");
    expect(html).toContain(`Gateway request ${ulid}`);
    expect(html).toContain("Provider request attempted: no");
  });
});
