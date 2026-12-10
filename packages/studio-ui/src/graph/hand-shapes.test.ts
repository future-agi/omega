// The map's layout on graphs people draw (lane S2-GRAPH, fix round 3): the round-3 verifier's shapes, where two
// condition edges enter one step, one skips a row down another's column, routers fan out and loops come back from a
// middle branch, LangGraph's supervisor, ReAct, CRAG, Self-RAG, Adaptive RAG and network shapes, and expanded teams.
// Each is held to every check in loop-layout-checks.ts with no allowance at all (hand-made mode): no pill on a card or
// on another pill, no line through a card or under another edge's pill, no two edges on one line unless they leave or
// enter one step together, every loop pill beside its lane. Aggregated, with taller slots (a failed step's error, an
// Expanded list), and laid out twice with the same result.

import { describe, expect, it } from "vitest";
import type { StudioGraphEdge, StudioGraphNode } from "@omega/studio-protocol/client";
import { layoutGraph, NODE_HEIGHT } from "./layout.js";
import { boxes, expectCleanLoops, forwardPillOf, type Doc } from "./loop-layout-checks.js";
import { gedge, gnode, graphDoc } from "./map-test-runs.js";

const until = { path: "output.content.ok", equals: true };
const loop = (s: string, t: string, label: string | null, max = 3, extra: Partial<StudioGraphEdge> = {}) => gedge(s, t, { label, loop: { until, maxPasses: max }, ...extra });
const br = (s: string, t: string, label: string, extra: Partial<StudioGraphEdge> = {}) => gedge(s, t, { kind: "branch", label, condition: { path: "output.content.route", equals: label }, ...extra });
const fb = (s: string, t: string, label: string | null = null, extra: Partial<StudioGraphEdge> = {}) => gedge(s, t, { kind: "fallback", label, ...extra });
const cond = (s: string, t: string, label: string, extra: Partial<StudioGraphEdge> = {}) => gedge(s, t, { kind: "conditional", label, ...extra });
const plain = (s: string, t: string, extra: Partial<StudioGraphEdge> = {}) => gedge(s, t, extra);
const n = (id: string, kind: StudioGraphNode["kind"] = "tool", extra: Partial<StudioGraphNode> = {}) => gnode(id, kind, { label: extra.label ?? id, ...extra });

export const HAND_SHAPES: Record<string, Doc> = {};
/**
 * Shapes Omega core refuses (each worker's loop back to one supervisor overlaps the others), which an observed graph
 * could still bring: held to every check too (no pill on a card, a pill or a line it does not belong to), but with four
 * or five loops through one gap a loop pill may sit on its own line rather than beside its lane, have a forward line
 * under it, or go just beyond everything at its height (counted, at most one each, as on generated graphs).
 */
const OVERLAPPING: Record<string, Doc> = {};
for (const k of [2, 3, 4, 5]) {
  const workers = Array.from({ length: k }, (_, i) => `worker_${i + 1}`);
  HAND_SHAPES[`lg-supervisor-${k}`] = graphDoc(
    [n("__start__", "input"), n("supervisor", "node"), ...workers.map((w) => n(w, "node")), n("__end__", "output")],
    [plain("__start__", "supervisor"), ...workers.map((w) => cond("supervisor", w, w)), cond("supervisor", "__end__", "FINISH"), ...workers.map((w) => plain(w, "supervisor"))]);
  OVERLAPPING[`supervisor-${k}, every worker reports back`] = graphDoc(
    [n("in", "input"), n("supervisor", "decision"), ...workers.map((w) => n(w, "agent")), n("finish", "tool"), n("out", "output")],
    [plain("in", "supervisor"), ...workers.map((w) => br("supervisor", w, `next = ${w}`)), fb("supervisor", "finish", "done"),
      ...workers.map((w) => loop(w, "supervisor", "report back", 5)), plain("finish", "out")]);
}
HAND_SHAPES["lg-react"] = graphDoc([n("__start__", "input"), n("agent", "node"), n("tools", "node"), n("__end__", "output")],
  [plain("__start__", "agent"), cond("agent", "tools", "tools"), cond("agent", "__end__", "__end__"), plain("tools", "agent")]);
HAND_SHAPES["plan-execute"] = graphDoc([n("in", "input"), n("planner", "agent"), n("execute", "agent"), n("replan", "agent"), n("answer", "tool"), n("out", "output")],
  [plain("in", "planner"), plain("planner", "execute"), plain("execute", "replan"), loop("replan", "execute", "steps left", 8), br("replan", "answer", "route = done"), plain("answer", "out")]);
HAND_SHAPES["reflection"] = graphDoc([n("in", "input"), n("generate", "agent"), n("reflect", "agent"), n("out", "output")],
  [plain("in", "generate"), plain("generate", "reflect"), loop("reflect", "generate", "revise", 3), fb("reflect", "out", "good enough")]);
HAND_SHAPES["lg-crag"] = graphDoc(
  [n("__start__", "input"), n("retrieve", "node"), n("grade_documents", "node"), n("transform_query", "node"), n("web_search_node", "node"), n("generate", "node"), n("__end__", "output")],
  [plain("__start__", "retrieve"), plain("retrieve", "grade_documents"), cond("grade_documents", "transform_query", "transform_query"), cond("grade_documents", "generate", "generate"),
    plain("transform_query", "web_search_node"), plain("web_search_node", "generate"), plain("generate", "__end__")]);
HAND_SHAPES["lg-self-rag"] = graphDoc(
  [n("__start__", "input"), n("retrieve", "node"), n("grade_documents", "node"), n("transform_query", "node"), n("generate", "node"), n("__end__", "output")],
  [plain("__start__", "retrieve"), plain("retrieve", "grade_documents"), cond("grade_documents", "transform_query", "transform_query"), cond("grade_documents", "generate", "generate"),
    plain("transform_query", "retrieve"), cond("generate", "generate", "not supported"), cond("generate", "__end__", "useful"), cond("generate", "transform_query", "not useful")]);
HAND_SHAPES["lg-adaptive-rag"] = graphDoc(
  [n("__start__", "input"), n("web_search", "node"), n("retrieve", "node"), n("grade_documents", "node"), n("transform_query", "node"), n("generate", "node"), n("__end__", "output")],
  [cond("__start__", "web_search", "web_search"), cond("__start__", "retrieve", "vectorstore"), plain("web_search", "generate"), plain("retrieve", "grade_documents"),
    cond("grade_documents", "transform_query", "transform_query"), cond("grade_documents", "generate", "generate"), plain("transform_query", "retrieve"),
    cond("generate", "generate", "not supported"), cond("generate", "__end__", "useful"), cond("generate", "transform_query", "not useful")]);
HAND_SHAPES["lg-network-3"] = graphDoc([n("__start__", "input"), n("a", "node"), n("b", "node"), n("c", "node"), n("__end__", "output")],
  [plain("__start__", "a"), cond("a", "b", "go b"), cond("a", "c", "go c"), cond("a", "__end__", "finish"), cond("b", "a", "go a"), cond("b", "c", "go c"), cond("b", "__end__", "finish"),
    cond("c", "a", "go a"), cond("c", "b", "go b"), cond("c", "__end__", "finish")]);
HAND_SHAPES["two loops and a branch"] = graphDoc(
  [n("in", "input"), n("research", "agent"), n("check", "decision"), n("write", "agent"), n("review", "decision"), n("publish", "tool"), n("editor", "tool"), n("out", "output")],
  [plain("in", "research"), plain("research", "check"), loop("check", "research", "missing sources", 4), fb("check", "write", "enough sources"), plain("write", "review"),
    loop("review", "write", "needs work", 3), br("review", "publish", "verdict = approved"), fb("review", "editor", "still needs work"), plain("publish", "out"), plain("editor", "out")]);
const team = (t: string) => {
  const p = { parentId: t, depth: 1 };
  return {
    nodes: [n(`${t}.sup`, "decision", { ...p, label: "Supervisor" }), n(`${t}.w1`, "agent", { ...p, label: "Researcher" }), n(`${t}.w2`, "agent", { ...p, label: "Writer" }), n(`${t}.end`, "tool", { ...p, label: "Hand back" })],
    edges: [br(`${t}.sup`, `${t}.w1`, "next = research", { parentId: t }), br(`${t}.sup`, `${t}.w2`, "next = write", { parentId: t }), fb(`${t}.sup`, `${t}.end`, "done", { parentId: t }),
      loop(`${t}.w1`, `${t}.sup`, "report back", 4, { parentId: t }), loop(`${t}.w2`, `${t}.sup`, "report back", 4, { parentId: t })]
  };
};
const group = (id: string, entry: string) => n(id, "workflow", { subgraph: { workflowId: id, name: id, mode: "workflow", expanded: true, nodeCount: 4, edgeCount: 5, totalNodeCount: 4, entryNodeIds: [entry], outputNodeId: null } });
const t1 = team("team1");
const t2 = team("team2");
HAND_SHAPES["teams, expanded"] = graphDoc(
  [n("in", "input"), group("team1", "team1.sup"), group("team2", "team2.sup"), n("top", "decision"), n("out", "output"), ...t1.nodes, ...t2.nodes],
  [plain("in", "top"), br("top", "team1", "route = research"), br("top", "team2", "route = write"), loop("team1", "top", "not done", 3), plain("team2", "out"), ...t1.edges, ...t2.edges]);
for (const k of [3, 5, 7]) {
  const hs = Array.from({ length: k }, (_, i) => `handler_${i + 1}`);
  HAND_SHAPES[`router-${k}`] = graphDoc(
    [n("in", "input"), n("route", "decision"), ...hs.map((h) => n(h, "tool")), n("other", "tool"), n("out", "output")],
    [plain("in", "route"), ...hs.map((h) => br("route", h, `route = ${h}`)), fb("route", "other", "otherwise"), ...hs.map((h) => plain(h, "out")), plain("other", "out")]);
  const ws = Array.from({ length: k }, (_, i) => `worker_${i + 1}`);
  HAND_SHAPES[`supervisor-collect-${k}`] = graphDoc(
    [n("in", "input"), n("supervisor", "decision"), ...ws.map((w) => n(w, "agent")), n("collect", "tool"), n("out", "output")],
    [plain("in", "supervisor"), ...ws.map((w) => br("supervisor", w, `next = ${w}`)), ...ws.map((w) => plain(w, "collect")),
      loop("collect", "supervisor", "more to do", 5), fb("collect", "out", "once the loop ends")]);
}
HAND_SHAPES["router with a skip"] = graphDoc(
  [n("in", "input"), n("route", "decision"), n("lookup", "tool"), n("refund", "tool"), n("answer", "agent"), n("out", "output")],
  [plain("in", "route"), br("route", "lookup", "route = order"), br("route", "answer", "route = question"), fb("route", "out", "route = spam"),
    plain("lookup", "refund"), br("lookup", "answer", "found = false"), plain("refund", "answer"), plain("answer", "out")]);
HAND_SHAPES["two deciders"] = graphDoc(
  [n("in", "input"), n("triage", "decision"), n("a", "tool"), n("b", "tool"), n("c", "tool"), n("check", "decision"), n("ok", "tool"), n("retry", "tool"), n("out", "output")],
  [plain("in", "triage"), br("triage", "a", "kind = billing"), br("triage", "b", "kind = shipping"), fb("triage", "c", "kind = other"),
    plain("a", "check"), plain("b", "check"), plain("c", "check"), br("check", "ok", "status = resolved"), fb("check", "retry", "status = open"),
    loop("retry", "triage", "try again", 3), plain("ok", "out"), fb("retry", "out", "gave up")]);
HAND_SHAPES["early exit"] = graphDoc(
  [n("in", "input", { label: "Ticket" }), n("guard", "decision", { label: "Check the ticket" }), n("answer", "agent", { label: "Draft the answer" }), n("human", "approval", { label: "Ask a person" }), n("out", "output", { label: "Reply" })],
  [plain("in", "guard"), br("guard", "answer", "safe = yes"), fb("guard", "out", "blocked"), br("answer", "out", "confident = yes"), fb("answer", "human", "unsure"), plain("human", "out")]);
// The round-3 verifier's two blocking graphs: route = spam skips a row down Draft's column into Reply, beside tone = ok;
// two reviewers each send a pass and a fail into Publish and Hold.
HAND_SHAPES["triage with an early exit"] = graphDoc(
  [n("triage", "decision", { label: "Triage" }), n("lookup", "tool", { label: "Look up order" }), n("draft", "agent", { label: "Draft reply" }), n("reply", "output", { label: "Reply" })],
  [plain("triage", "lookup"), plain("triage", "draft"), br("triage", "reply", "route = spam"), br("draft", "reply", "tone = ok"), br("lookup", "reply", "found = yes"), loop("draft", "triage", "not grounded", 3)]);
HAND_SHAPES["triage with an early exit, no loop"] = graphDoc(
  [n("triage", "decision", { label: "Triage" }), n("lookup", "tool", { label: "Look up order" }), n("draft", "agent", { label: "Draft reply" }), n("reply", "output", { label: "Reply" })],
  [plain("triage", "lookup"), plain("triage", "draft"), br("triage", "reply", "route = spam"), br("draft", "reply", "tone = ok"), br("lookup", "reply", "found = yes")]);
HAND_SHAPES["two reviewers"] = graphDoc(
  [n("in", "input", { label: "Brief" }), n("write", "agent", { label: "Write" }), n("legal", "agent", { label: "Legal review" }), n("brand", "agent", { label: "Brand review" }), n("publish", "tool", { label: "Publish" }), n("hold", "tool", { label: "Hold" }), n("out", "output", { label: "Result" })],
  [plain("in", "write"), plain("write", "legal"), plain("write", "brand"), br("legal", "publish", "legal = ok"), br("brand", "publish", "brand = ok"), fb("legal", "hold", "legal = no"), fb("brand", "hold", "brand = no"), plain("publish", "out"), plain("hold", "out")]);
HAND_SHAPES["chain with a skip"] = graphDoc(
  [n("in", "input", { label: "Question" }), n("classify", "decision", { label: "Classify" }), n("search", "tool", { label: "Search" }), n("answer", "agent", { label: "Answer" }), n("out", "output", { label: "Result" })],
  [plain("in", "classify"), br("classify", "search", "needs facts = yes"), br("classify", "answer", "needs facts = no"), br("search", "answer", "found = yes"), fb("search", "out", "found = no"), plain("answer", "out")]);
// The verifier's failed-long graph: a step whose error grows its card, inside the appeal loop.
HAND_SHAPES["a failed check inside an appeal loop"] = graphDoc(
  [n("in", "input"), n("plan", "tool"), n("check", "tool"), n("notify", "tool"), n("refund", "tool"), n("deny", "tool"), n("wait", "tool"), n("out", "output")],
  [plain("in", "plan"), plain("plan", "check"), plain("plan", "notify"), br("check", "refund", "policy = allows refund"), fb("check", "deny", "policy = denies"),
    br("notify", "wait", "channel = email"), fb("notify", "out", "channel = none"), loop("deny", "plan", "customer appeals", 2, { id: "appeal" }),
    plain("refund", "out"), fb("deny", "out"), plain("wait", "out")]);

describe("the map on graphs core refuses (overlapping loops): every check, the loop pills' places counted", () => {
  for (const [name, doc] of Object.entries(OVERLAPPING)) {
    it(name, () => {
      const tally = expectCleanLoops(doc, layoutGraph(doc), true);
      // Four or five loops crowd one 32 px gap: at most one pill goes just beyond everything at its height (on nothing).
      expect(tally.places.away ?? 0, "at most one loop pill away from its loop").toBeLessThanOrEqual(1);
      expect(tally.overForward, "at most one loop pill with a forward line under it").toBeLessThanOrEqual(1);
    });
  }
});

describe("the map on graphs people draw: every check, no allowance", () => {
  for (const [name, doc] of Object.entries(HAND_SHAPES)) {
    it(name, () => {
      const layout = layoutGraph(doc);
      expectCleanLoops(doc, layout);
      expect(layoutGraph(JSON.parse(JSON.stringify(doc)) as Doc), "the same on every layout").toEqual(layout);
      // Taller slots (a long error on one card, an Expanded list on another), every check again.
      const tall = new Map(doc.nodes.filter((node) => node.subgraph === null).map((node, index) => [node.id, NODE_HEIGHT + (index % 3 === 1 ? 52 : index % 5 === 2 ? 96 : 0)]));
      expectCleanLoops(doc, layoutGraph(doc, { heights: tall }));
    });
  }

  it("triage with an early exit: route = spam and tone = ok each get their own room, beside the cards", () => {
    const doc = HAND_SHAPES["triage with an early exit, no loop"]!;
    const layout = layoutGraph(doc);
    const spam = layout.forward.get("triage-reply")!;
    const tone = layout.forward.get("draft-reply")!;
    const a = forwardPillOf(spam.pill!, "route = spam");
    const b = forwardPillOf(tone.pill!, "tone = ok");
    const apart = a.x + a.width < b.x || b.x + b.width < a.x || a.y + a.height < b.y || b.y + b.height < a.y;
    expect(apart, "the two pills are apart").toBe(true);
    // route = spam skips the row of Look up order and Draft reply: its pill sits in that row, beside both cards.
    const cards = boxes(layout);
    const draft = cards.get("draft")!;
    expect(a.y).toBeGreaterThanOrEqual(draft.y);
    expect(a.y + a.height).toBeLessThanOrEqual(draft.y + draft.height);
  });

  it("a failed step whose error grows its card moves the rows below it down, and the appeal loop still goes round it", () => {
    const doc = HAND_SHAPES["a failed check inside an appeal loop"]!;
    const plainLayout = layoutGraph(doc);
    const grown = layoutGraph(doc, { heights: new Map([["check", 148]]) });
    const before = boxes(plainLayout);
    const after = boxes(grown);
    expect(after.get("check")!.height).toBe(148);
    for (const id of ["refund", "deny", "wait"]) expect(after.get(id)!.y, `${id} moved down`).toBe(before.get(id)!.y + 148 - NODE_HEIGHT);
    expect(after.get("plan")!.y, "the rows above stay").toBe(before.get("plan")!.y);
    expectCleanLoops(doc, grown);
  });
});
