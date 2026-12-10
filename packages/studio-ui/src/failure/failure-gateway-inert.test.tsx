import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { FailureCard, type FailureCardProps } from "./FailureCard.js";
import { FailureCard as BaseFailureCard } from "./failure-gateway-base.fixture.js";
import { GatewayEvidencePanel } from "../gateway-evidence/GatewayEvidence.js";

// Exactly the legacy failure-retry harness shape: no api, gate, epoch or streamRun.
const fixture = vi.hoisted(() => {
  const api = { previewFork: vi.fn(), fork: vi.fn() };
  return {
    api, connection: { call: <T,>(request: (client: typeof api) => T): T => request(api) },
    streamRun: vi.fn(), reread: vi.fn(), streamCapable: false
  };
});
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: fixture.streamCapable
  ? { ...fixture.connection, api: { streamRun: fixture.streamRun } } : fixture.connection }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
// Call through to the REAL reread hook if mounted. This must not run with the minimal mock.
vi.mock("../app/reread-admission.js", async (original) => {
  const actual = await original<typeof import("../app/reread-admission.js")>();
  return { ...actual, useRereadStream: (...args: Parameters<typeof actual.useRereadStream>) => {
    fixture.reread();
    return actual.useRereadStream(...args);
  } };
});

const props: FailureCardProps = {
  runId: "historical-failure", view: { entryId: "support", status: "failed", steps: [],
    checkpoints: [{ id: "before-draft", phase: "after_superstep", nextNodeIds: ["draft"], completedNodeIds: ["input"] }]
  } as unknown as StudioRunView,
  agent: "Support", title: (id) => id, canRetry: true, primary: false, onRetried: vi.fn(),
  failed: { nodeId: "draft", nodeKind: "agent", error: "429 Too Many Requests: retry after 2s",
    attempts: 1, declared: 1, step: 1, input: undefined, durationMs: 100 }
};
beforeEach(() => { vi.clearAllMocks(); fixture.streamCapable = false; });

describe("gateway evidence is inert without an event stream target", () => {
  it("renders byte-identical base FailureCard markup with the failure-retry minimal connection mock", () => {
    const base = renderToStaticMarkup(<BaseFailureCard {...props} />);
    const html = renderToStaticMarkup(<FailureCard {...props} />);
    expect(html).toBe(base);
    expect(html).not.toContain("gateway-evidence");
    expect(fixture.reread).not.toHaveBeenCalled();
    expect(fixture.connection.call).toBeTypeOf("function");
    expect(fixture.api.previewFork).not.toHaveBeenCalled();
    expect(fixture.api.fork).not.toHaveBeenCalled();
    expect(fixture.streamRun).not.toHaveBeenCalled();
  });
  it.each([undefined, "", "   "])("does not mount the connected child for run id %s even with streamRun", (runId) => {
    fixture.streamCapable = true;
    expect(renderToStaticMarkup(<GatewayEvidencePanel runId={runId} />)).toBe("");
    expect(fixture.reread).not.toHaveBeenCalled();
    expect(fixture.streamRun).not.toHaveBeenCalled();
  });
  it("unmounting/remounting a legacy render cannot accidentally open a read", () => {
    for (let visit = 0; visit < 3; visit++) {
      expect(renderToStaticMarkup(<FailureCard {...props} />)).toBe(renderToStaticMarkup(<BaseFailureCard {...props} />));
    }
    expect(fixture.reread).not.toHaveBeenCalled();
    expect(fixture.streamRun).not.toHaveBeenCalled();
  });
});
