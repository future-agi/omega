import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FailureCard } from "./FailureCard.js";
import type { StudioModelGatewayEvent, StudioRunView } from "@omega/studio-protocol/client";
import { foldGatewayEvidence, type GatewayEvidenceRow } from "../gateway-evidence/gateway-evidence.js";

const read = vi.hoisted(() => ({ runIds: [] as Array<string | undefined>, captured: undefined as readonly GatewayEvidenceRow[] | undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: { api: { streamRun: vi.fn() } } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../gateway-evidence/useGatewayEvidence.js", () => ({ useGatewayEvidence: (runId: string | undefined) => {
  read.runIds.push(runId);
  return { failed: false, rows: read.captured ?? ["draft", "draft", "another-node"].map((nodeId, index) => ({ runId, nodeId, sequence: index + 1,
    request: { requestKey: `request-${index}`, callId: `call-${index}`, executionId: "old-execution", runtimeRunId: "runtime", model: "demo", turn: 0,
      phase: "final", evidence: { dispatched: index === 0 ? true : false, gatewayRequestId: null, clientRequestId: `client-demo-${index}` } }
  })) };
} }));
const card = () => renderToStaticMarkup(<FailureCard runId="historical-run" view={{ entryId: "entry", steps: [], checkpoints: [] } as unknown as StudioRunView}
  agent="Demo" failed={{ nodeId: "draft", nodeKind: "agent", error: "managed_model_unpriced", attempts: 1, declared: 1, step: 1,
    input: undefined, durationMs: 1 }} title={(id) => id} canRetry={false} primary={false} onRetried={vi.fn()} />);
beforeEach(() => { read.runIds.length = 0; read.captured = undefined; });

describe("failure gateway request context", () => {
  it("binds the historical run and failed node without guessing the failed HTTP request", () => {
    const html = card();
    expect(read.runIds.at(-1)).toBe("historical-run");
    expect(html).toContain("Requests recorded for this node");
    expect(html).toContain("Your request id client-demo-0"); expect(html).toContain("Your request id client-demo-1");
    expect(html).not.toContain("client-demo-2"); expect(html).toContain("old-execution");
    expect(html).toContain("Request 1"); expect(html).toContain("Request 2");
  });
  it("the stream event a thrown refusal-like error becomes reaches the real error panel", () => {
    // The event Studio's step hooks emit when a failed model stream carries that error, exactly as
    // packages/studio/src/calls/step-hooks-refusal-event.test.ts pins it. A change there changes this literal too.
    const refusal: StudioModelGatewayEvent = {
      kind: "studio.model.gateway", timestamp: "1970-01-01T00:00:00.000Z", workflowId: "workflow", workflowRunId: "execution",
      traceId: "trace", nodeId: "draft", nodeKind: "agent", metadata: { gatewayRequest: {
        requestKey: JSON.stringify(["gateway", "01ARZ3NDEKTSV4RRFFQ69G5FAV"]), callId: "model_runtime_0", executionId: "execution",
        runtimeRunId: "runtime", model: "demo", turn: 0, phase: "final",
        evidence: { dispatched: false, gatewayRequestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", clientRequestId: "client-demo-refusal" }
      } }
    };
    // The panel consumes the same normalized event, as it arrives over the stream, never the error text or object.
    read.captured = foldGatewayEvidence([], "historical-run", JSON.parse(JSON.stringify(refusal)), 1);
    const html = card();
    expect(read.captured).toHaveLength(1);
    expect(html).toContain("Provider request attempted: no");
    expect(html).toContain("Gateway request 01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(html).toContain("Your request id client-demo-refusal");
  });
});
