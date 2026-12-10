// Test data for the map's unit tests (imported by *.test.ts only, so the page never bundles it): graph documents and
// runs shaped as `GET /studio/v1/entries/{id}/graph` and `GET /studio/v1/runs/{id}` return them on the fixture
// project. The Router (input → route → fast | slow → final), Approval pair (refund and discount side by side) and the
// Support sample (input → lookup → draft → reply → final).

import type { StudioCheckpoint, StudioGraphDocument, StudioGraphEdge, StudioGraphNode, StudioRunView } from "@omega/studio-protocol/client";
import { runFromView, type RunModel } from "../run/run-model.js";

type Kind = StudioGraphNode["kind"];

export const gnode = (id: string, kind: Kind, extra: Partial<StudioGraphNode> = {}): StudioGraphNode => ({
  id, localId: id, parentId: null, depth: 0, kind, label: null, description: null, config: null, fingerprint: "sha256:x", subgraph: null, ...extra
});

export const gedge = (source: string, target: string, extra: Partial<StudioGraphEdge> = {}): StudioGraphEdge => ({
  id: `${source}-${target}`, localId: `${source}-${target}`, parentId: null, source, target, kind: null, label: null, condition: null, config: null, ...extra
});

export function graphDoc(nodes: StudioGraphNode[], edges: StudioGraphEdge[]): StudioGraphDocument {
  return {
    protocol: "omega.studio.graph.v1", entryId: "e", kind: "workflow", static: true, workflowId: "e", name: "e", fingerprint: "sha256:g",
    entryNodeIds: [nodes[0]!.id], outputNodeId: nodes.at(-1)!.id, xray: { requested: 0, available: 0 }, nodes, edges, issues: []
  } as unknown as StudioGraphDocument;
}

const FAST = JSON.stringify({ route: "fast" });

export const ROUTER = graphDoc(
  [gnode("input", "input"), gnode("route", "agent", { config: { agentId: "route-agent", model: "router-function", tools: [] } }),
    gnode("fast", "decision", { label: "Fast lane" }), gnode("slow", "decision", { label: "Slow lane" }), gnode("final", "output")],
  [gedge("input", "route"),
    gedge("route", "fast", { kind: "branch", label: "route = fast", condition: { path: "output.content", equals: FAST } }),
    gedge("route", "slow", { kind: "branch", label: "route = slow", condition: { path: "output.content", equals: JSON.stringify({ route: "slow" }) } }),
    gedge("fast", "final"), gedge("slow", "final")]
);

export const PAIR = graphDoc(
  [gnode("input", "input"), gnode("refund", "approval"), gnode("discount", "approval"), gnode("settle", "tool", { config: { tool: "settle_order" } }),
    gnode("final", "output")],
  [gedge("input", "refund"), gedge("input", "discount"), gedge("refund", "settle"), gedge("discount", "settle"), gedge("settle", "final")]
);

const at = (second: number) => `2026-10-17T10:00:${String(second).padStart(2, "0")}.000Z`;

export const step = (nodeId: string, kind: Kind, superstep: number, output: unknown, extra: Record<string, unknown> = {}) => ({
  nodeId, kind, status: "succeeded", superstep, startedAt: at(superstep), endedAt: at(superstep + 1), input: null, output, ...extra
});

export const checkpoint = (superstep: number, completed: string[], matched: string[], next: string[], phase: StudioCheckpoint["phase"] = "after_superstep"): StudioCheckpoint => ({
  id: `cp${superstep}${phase}`, phase, superstep, createdAt: at(superstep + 1), completedNodeIds: completed, scheduledNodeIds: next,
  matchedEdgeIds: matched, nextNodeIds: next, state: {}
});

export function runView(status: StudioRunView["status"], steps: unknown[], checkpoints: StudioCheckpoint[], extra: Partial<StudioRunView> = {}): StudioRunView {
  return {
    id: "run_1", workflowId: "e", traceId: "t", status, createdAt: at(0), updatedAt: at(9), startedAt: at(0), endedAt: status === "running" ? null : at(9),
    output: null, supersteps: checkpoints.length, steps, checkpoints, threadId: "th_1", entryId: "e", ...extra
  } as unknown as StudioRunView;
}

/** The Router's run on the fixture: route answers {"route":"fast"}, so fast and final run and slow never does. */
export function routerDone(): RunModel {
  return runFromView(runView("succeeded", [
    step("input", "input", 0, { question: "Which lane?" }),
    step("route", "agent", 1, { agentId: "route-agent", runId: "r1", content: FAST, learningItems: [] }),
    step("fast", "decision", 2, { question: "Which lane?" }),
    step("final", "output", 3, "Took the fast lane")
  ], [
    checkpoint(0, ["input"], ["input-route"], ["route"]),
    checkpoint(1, ["input", "route"], ["input-route", "route-fast"], ["fast"]),
    checkpoint(2, ["input", "route", "fast"], ["input-route", "route-fast", "fast-final"], ["final"]),
    checkpoint(3, ["input", "route", "fast", "final"], ["input-route", "route-fast", "fast-final"], []),
    checkpoint(3, ["input", "route", "fast", "final"], ["input-route", "route-fast", "fast-final"], [], "finished")
  ]));
}

/** The Approval pair after both approvals: refund and discount ran side by side (superstep 1). */
export function pairDone(): RunModel {
  return runFromView(runView("succeeded", [
    step("input", "input", 0, { amount: 120 }),
    step("refund", "approval", 1, { approved: true }), step("discount", "approval", 1, { approved: true }),
    step("settle", "tool", 2, { settled: true }, { toolResult: { id: "c", name: "settle_order", ok: true, content: { settled: true } } }),
    step("final", "output", 3, { settled: true })
  ], [
    checkpoint(0, ["input"], ["input-refund", "input-discount"], ["refund", "discount"]),
    checkpoint(1, ["input", "refund", "discount"], ["input-refund", "input-discount", "refund-settle", "discount-settle"], ["settle"]),
    checkpoint(2, ["input", "refund", "discount", "settle"], ["input-refund", "input-discount", "refund-settle", "discount-settle", "settle-final"], ["final"]),
    checkpoint(3, ["input", "refund", "discount", "settle", "final"], ["input-refund", "input-discount", "refund-settle", "discount-settle", "settle-final"], [])
  ]));
}
