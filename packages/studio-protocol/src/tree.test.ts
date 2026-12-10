// The tree projection: tree events validate field by field, a custom frame carries them under `omega.tree`, the
// fold applies changes and certificates in order, starts over on a new tree execution and skips a repeated seq,
// and defineStudioEntry brands what the `tree` entry kind recognises. Events are hand-written (deterministic).
import { describe, expect, it } from "vitest";
import {
  defineStudioEntry, foldStudioTree, isStudioEntryDefinition, parseStudioTreeEvent, STUDIO_TREE_PROTOCOL, studioTreeEventOfFrame,
  type StudioTreeEvent, type StudioTreeNodeSnapshot
} from "./index.js";

const task = (id: string, parentId: string | null, goal: string, status: StudioTreeNodeSnapshot["status"], attempts = 0): StudioTreeNodeSnapshot =>
  ({ id, parentId, depth: parentId === null ? 0 : 1, goal, status, attempts, assignee: null });
const event = (seq: number, kind: string, node: StudioTreeNodeSnapshot | null, extra: Partial<StudioTreeEvent> = {}): StudioTreeEvent => ({
  protocol: STUDIO_TREE_PROTOCOL, seq, tree: "t1", kind, node, detail: null, verdict: null, evidence: null, certificateKind: null, changes: [], ...extra
});

const EVENTS: StudioTreeEvent[] = [
  event(1, "enter", task("n1", null, "root", "pending")),
  event(2, "decompose", task("n1", null, "root", "decomposed", 1), { changes: [task("n2", "n1", "a", "pending"), task("n3", "n1", "b", "pending")] }),
  event(3, "certify", task("n2", "n1", "a", "solving", 1), { verdict: "fail", evidence: "missing a case", certificateKind: "formal", output: "draft" }),
  event(4, "certify", task("n2", "n1", "a", "solving", 2), { verdict: "pass", evidence: "ok", certificateKind: "formal" }),
  event(5, "tree_revise", task("n2", "n1", "a", "solving", 2), { changes: [task("n3", "n1", "b, signed", "pending")] }),
  event(6, "end", null, { verified: true, reason: null })
];

describe("the tree projection (hand-written events)", () => {
  it("folds changes and certificates in order", () => {
    const fold = foldStudioTree(EVENTS);
    expect(fold).toMatchObject({ tree: "t1", rootId: "n1", events: 6, ended: true, verified: true });
    expect(fold.nodes.map((node) => [node.id, node.parentId, node.status, node.verdict, node.revised])).toEqual([
      ["n1", null, "decomposed", null, false], ["n2", "n1", "solving", "pass", false], ["n3", "n1", "pending", null, true]
    ]);
    expect(fold.nodes[1]!.certificates.map((item) => [item.attempt, item.verdict, item.evidence, item.output ?? null])).toEqual([
      [1, "fail", "missing a case", "draft"], [2, "pass", "ok", null]
    ]);
    expect(foldStudioTree(EVENTS.slice(0, 2)).nodes).toHaveLength(3);
    expect(foldStudioTree(EVENTS.slice(0, 1)).nodes).toHaveLength(1);
  });

  it("starts over on a new tree execution and skips an event it already folded", () => {
    const again = [...EVENTS.slice(0, 3), EVENTS[2]!, { ...EVENTS[0]!, tree: "t2" }];
    const fold = foldStudioTree(again);
    expect(fold).toMatchObject({ tree: "t2", events: 1, ended: false });
    expect(foldStudioTree(EVENTS.slice(0, 3).concat(EVENTS[2]!)).events).toBe(3);
  });

  it("validates events field by field, and reads them from custom frames named omega.tree only", () => {
    for (const valid of EVENTS) expect(parseStudioTreeEvent(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
    const broken: unknown[] = [
      { ...EVENTS[0], protocol: "x" }, { ...EVENTS[0], seq: 0 }, { ...EVENTS[0], node: null }, { ...EVENTS[2], verdict: "maybe" },
      { ...EVENTS[0], node: { ...EVENTS[0]!.node, status: "done" } }, { ...EVENTS[1], changes: [null] }, { ...EVENTS[0], tree: "" }
    ];
    for (const value of broken) expect(parseStudioTreeEvent(value)).toBeUndefined();
    expect(studioTreeEventOfFrame({ mode: "custom", data: { name: "omega.tree", data: EVENTS[0] } })).toEqual(EVENTS[0]);
    expect(studioTreeEventOfFrame({ mode: "custom", data: { name: "other", data: EVENTS[0] } })).toBeUndefined();
    expect(studioTreeEventOfFrame({ mode: "events", data: { name: "omega.tree", data: EVENTS[0] } })).toBeUndefined();
  });

  it("carries evidence left out for its length: only with null evidence, and the fold puts it on the certificate", () => {
    const leftOut = event(3, "certify", task("n2", "n1", "a", "solving", 1), {
      verdict: "fail", evidence: null, evidenceLeftOut: 12_034, certificateKind: "formal"
    });
    expect(parseStudioTreeEvent(JSON.parse(JSON.stringify(leftOut)))).toEqual(leftOut);
    for (const bad of [-1, 0, 1.5, "12034", null]) expect([bad, parseStudioTreeEvent({ ...leftOut, evidenceLeftOut: bad })]).toEqual([bad, undefined]);
    expect(parseStudioTreeEvent({ ...leftOut, evidence: "kept" })).toBeUndefined();
    const fold = foldStudioTree([EVENTS[0]!, EVENTS[1]!, leftOut, EVENTS[3]!]);
    expect(fold.nodes[1]!.certificates.map((item) => [item.verdict, item.evidence, item.evidenceLeftOut ?? null])).toEqual([
      ["fail", null, 12_034], ["pass", "ok", null]
    ]);
    expect(foldStudioTree([EVENTS[0]!, EVENTS[1]!, leftOut]).nodes[1]).toMatchObject({ verdict: "fail", evidence: null });
  });

  it("brands a defined tree entry, and refuses a definition with no run", () => {
    const entry = defineStudioEntry({ kind: "tree", run: async () => { throw new Error("not run here"); } });
    expect(isStudioEntryDefinition(entry)).toBe(true);
    expect(isStudioEntryDefinition({ kind: "tree", run: entry.run })).toBe(false);
    expect(Object.keys(entry)).toEqual(["kind", "run"]);
    expect(() => defineStudioEntry({ kind: "tree" } as never)).toThrow(/run must be a function/);
  });
});
