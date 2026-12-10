// The DECISION panel for a bridged LangGraph breakpoint that holds several pending nodes or a subgraph's node: one
// line lists every pending node. A single root-node pause renders as before.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import type { RunModel } from "../run/run-model.js";
import { DecisionPanel } from "./DecisionPanel.js";
import { decisionName } from "./decision-words.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>(),));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending, known: {}, record: () => undefined }) }));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => createElement("aside", {}, children as never) }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listInterrupts: () => Promise.resolve({ interrupts: [], pending: 0, lastEventId: null }),
  resolveInterrupt: () => new Promise(() => undefined)
}));

let connection: {
  api: StudioClient; epoch: number; gate: { kind: "ready" }; report: () => void; subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let pending: StudioInterrupt[], host: ActionHost | undefined;

beforeEach(() => {
  pending = [];
  connection = { api: {} as StudioClient, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

const root: StudioInterrupt = {
  id: "run-a:breakpoint:cp", runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "breakpoint", nodeId: "tools", label: null,
  key: "cp", checkpointId: "cp", reason: "The graph paused before tools.", input: null, answerSchema: null, tool: null, decisions: ["continue"],
  breakpoint: { before: ["tools"], after: [], nextNodeIds: ["tools"] }, status: "pending",
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
};
const child: StudioInterrupt = {
  ...root, nodeId: "review", childNodeId: "review:check", childLabel: null, reason: "The graph paused before review:check.",
  breakpoint: { before: ["review:check"], after: [], nextNodeIds: ["review:check"], listed: true }
};
const several: StudioInterrupt = {
  ...root, nodeId: "a", reason: "The graph paused before a, b.", breakpoint: { before: ["a", "b"], after: [], nextNodeIds: ["a", "b"], listed: true }
};
const after: StudioInterrupt = {
  ...root, nodeId: "a", reason: "The graph paused after a, b.", breakpoint: { before: [], after: ["a", "b"], nextNodeIds: [], listed: true }
};
const native: StudioInterrupt = {
  ...root, nodeId: "a", reason: "Paused at a breakpoint.", breakpoint: { before: ["a", "b"], after: [], nextNodeIds: ["a", "b"] }
};

function html(graph?: unknown): string {
  host = new ActionHost(() => createElement(DecisionPanel, { selection: { kind: "decision" }, entryId: "graph", graph: graph as never, runId: "run-a",
    run: { runId: "run-a", status: "waiting", nodes: {}, checkpoints: [], view: undefined } as unknown as RunModel, stepIndex: undefined, tab: undefined,
    selectTab: () => undefined, readOnly: false, onRun: () => undefined, runNote: undefined, close: () => undefined }));
  return renderToStaticMarkup(createElement("div", {}, host.tree));
}
const line = (markup: string) => /data-testid="decision-paused-nodes"[^>]*>(.*?)<\/p>/.exec(markup)?.[1]?.replace(/<[^>]*>/g, "");

describe("the DECISION panel's pending-nodes line", () => {
  it("U4: lists every pending node of a several-node pause", () => {
    pending = [several];
    const markup = html();
    expect(markup).toContain('data-testid="decision-paused-nodes"');
    expect(line(markup)).toBe("Paused before: A, B");
  });

  it("U4: names a subgraph's pending node as Parent › child", () => {
    pending = [child];
    const markup = html();
    expect(markup).toContain('data-testid="decision-paused-nodes"');
    expect(line(markup)).toBe("Paused before: Review › Check");
  });

  it("U4: an undrawn subgraph node is not given a root node's label of the same name", () => {
    pending = [child];
    const graph = { nodes: [{ id: "review", label: null }, { id: "check", label: "Spell check" }], edges: [] };
    expect(line(html(graph))).toBe("Paused before: Review › Check");
  });

  it("U4: a declared subgraph node keeps its declared label", () => {
    pending = [child];
    const graph = { nodes: [{ id: "review", label: null }, { id: "check", label: "Spell check" }], edges: [],
      breakpointDeclaration: { nodes: [{ id: "review:check", parentId: "review", localId: "check", label: "Final check" }] } };
    expect(line(html(graph))).toBe("Paused before: Review › Final check");
  });

  it("U4: an after-side pause reads Paused after, because those nodes already ran", () => {
    pending = [after];
    expect(line(html())).toBe("Paused after: A, B");
  });

  it("U4: a native multi-id breakpoint row (not from a bridged pause) shows no new line", () => {
    pending = [native];
    expect(html()).not.toContain("decision-paused-nodes");
  });

  it("U4: a single root breakpoint renders as before, with no pending-nodes line", () => {
    pending = [root];
    const markup = html();
    expect(markup).not.toContain("decision-paused-nodes");
    expect(markup).toContain("The graph paused before tools.");
  });

  it("U5: names the child pause as Parent › child", () => {
    expect(decisionName(child)).toBe("review › check");
  });

  it("U5: names a nested subgraph's pause by every segment after the parent", () => {
    expect(decisionName({ ...child, childNodeId: "review:inner:check" })).toBe("review › inner › check");
  });
});
