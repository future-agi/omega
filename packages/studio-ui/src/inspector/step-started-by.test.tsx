// The input step's "Why?" says who started the run, from the run's stamp (startedBy): the input is what the caller sent,
// so the step detail names that caller beside it, with the userId labelled as the caller's. A step that is no input, and
// a run with no stamp, say nothing more.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioGraphDocument, StudioRunStarter, StudioRunView } from "@omega/studio-protocol/client";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = () => ({ connection: { info: { capabilities: [] }, call: async () => ({}) }, gate: { kind: "ready" }, epoch: 0 });
  return { useConnection: value, useOptionalConnection: value };
});
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => undefined }));
vi.mock("./open-call.js", () => ({ usePendingCall: () => 0, takeOpenCall: () => undefined }));
vi.mock("../calls/useNodeCalls.js", () => ({ useNodeCalls: (runId: string, nodeId: string) => ({ calls: { runId, nodeId, contentLane: "local", throughSeq: 0, calls: [], streaming: null }, live: null, problem: undefined }) }));
vi.mock("../calls/NodeCalls.js", () => ({ NodeCalls: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));

const { runFromView } = await import("../run/run-model.js");
const { StepView } = await import("./StepView.js");

const at = "2026-11-16T10:00:00.000Z";
const node = (id: string, kind: string) => ({ id, kind, label: id, localId: id, config: {}, subgraph: null, description: null });
const graph = { nodes: [node("input", "input"), node("out", "output")], edges: [] } as unknown as StudioGraphDocument;
const view = (startedBy: StudioRunStarter | undefined) => ({
  id: "run_1", workflowId: "agent", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at, output: "ok",
  supersteps: 1, threadId: null, entryId: "support", checkpoints: [],
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: at, endedAt: at, input: { message: "Summarize" }, output: { message: "Summarize" } },
    { nodeId: "out", kind: "output", status: "succeeded", superstep: 1, startedAt: at, endedAt: at, input: { message: "Summarize" }, output: "ok" }
  ],
  ...(startedBy === undefined ? {} : { startedBy })
}) as unknown as StudioRunView;
const page = (startedBy: StudioRunStarter | undefined, nodeId = "input") => renderToStaticMarkup(
  <StepView run={runFromView(view(startedBy))} graph={graph} nodeId={nodeId} stepIndex={undefined} entryId="support" readOnly where={undefined}
    close={() => undefined} openFork={() => undefined} />
);
const why = (html: string) => html.match(/data-testid="step-why">([\s\S]*?)<\/section>/)?.[1] ?? "";

describe("who started the run, in the input step's Why", () => {
  it("names an API client and the userId it sent", () => {
    const part = why(page({ kind: "api", userId: "api-client-7" }));
    expect(part).toContain('data-testid="step-started-by"');
    expect(part).toContain("Started by API client");
    expect(part).toContain("User ID (sent by the caller): api-client-7");
    expect(part).not.toMatch(/\bYou\b/);
  });

  it("names a schedule by its cron expression", () => {
    const part = why(page({ kind: "schedule", schedule: { id: "cron_1", entry: "summarizer", cron: "0 6 * * *", timezone: "UTC" } }));
    expect(part).toContain("Started by schedule 0 6 * * *");
  });

  it("adds nothing for another step, or for a run with no stamp", () => {
    expect(page({ kind: "api" }, "out")).not.toContain("step-started-by");
    expect(page(undefined)).not.toContain("step-started-by");
  });
});
