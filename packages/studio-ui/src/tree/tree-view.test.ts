// The task tree's pure parts: the tidy layout (no two cards overlap, a parent sits over its children, depths are
// rows) and the words (verdict chips, marks, ×2). Shaped like the fixture `tree` entry's finished tree.
import { describe, expect, it } from "vitest";
import { layoutTaskTree, TREE_CARD_HEIGHT, TREE_CARD_WIDTH } from "./tidy-layout.js";
import { attemptsMark, taskMark, verdictLook } from "./tree-words.js";

const TREE = [
  { id: "n1", parentId: null }, { id: "n2", parentId: "n1" }, { id: "n3", parentId: "n1" }, { id: "n4", parentId: "n1" },
  { id: "n5", parentId: "n1" }, { id: "n6", parentId: "n3" }, { id: "n7", parentId: "n3" }
];

describe("the task tree's layout and words", () => {
  it("lays every task out once, without overlaps, each parent centred over its first and last child, one row per depth", () => {
    const layout = layoutTaskTree(TREE);
    expect(layout.tasks.map((task) => task.id)).toEqual(TREE.map((node) => node.id));
    const at = new Map(layout.tasks.map((task) => [task.id, task]));
    for (const a of layout.tasks) {
      for (const b of layout.tasks) {
        if (a === b) continue;
        const apart = a.x + TREE_CARD_WIDTH <= b.x || b.x + TREE_CARD_WIDTH <= a.x || a.y + TREE_CARD_HEIGHT <= b.y || b.y + TREE_CARD_HEIGHT <= a.y;
        expect(apart, `${a.id} and ${b.id}`).toBe(true);
      }
    }
    expect(at.get("n1")!.x).toBe((at.get("n2")!.x + at.get("n5")!.x) / 2);
    expect(at.get("n3")!.x).toBe((at.get("n6")!.x + at.get("n7")!.x) / 2);
    expect(new Set([at.get("n2")!.y, at.get("n3")!.y, at.get("n4")!.y, at.get("n5")!.y]).size).toBe(1);
    expect(at.get("n6")!.y).toBeGreaterThan(at.get("n3")!.y);
    expect(layout.edges.map((edge) => `${edge.parentId}>${edge.childId}`)).toEqual(["n1>n2", "n1>n3", "n1>n4", "n1>n5", "n3>n6", "n3>n7"]);
    expect(layout.width).toBeGreaterThanOrEqual(Math.max(...layout.tasks.map((task) => task.x + TREE_CARD_WIDTH)));
  });

  it("draws a task whose parent is not known yet as a root, and grows as tasks arrive", () => {
    expect(layoutTaskTree([{ id: "n6", parentId: "n3" }]).tasks).toHaveLength(1);
    expect(layoutTaskTree(TREE.slice(0, 1)).tasks).toHaveLength(1);
    expect(layoutTaskTree(TREE.slice(0, 5)).tasks).toHaveLength(5);
  });

  it("says each verdict as a word with its tone, and marks retries, revisions and prunes", () => {
    expect([verdictLook("pass"), verdictLook("fail"), verdictLook("insufficient"), verdictLook(null)]).toEqual([
      { word: "Pass", tone: "success" }, { word: "Fail", tone: "error" }, { word: "Uncertain", tone: "warning" }, { word: "Not checked", tone: "muted" }
    ]);
    expect([attemptsMark(1), attemptsMark(2)]).toEqual([undefined, "×2"]);
    expect([taskMark({ status: "pruned", revised: false }), taskMark({ status: "verified", revised: true }), taskMark({ status: "verified", revised: false })])
      .toEqual(["pruned", "revised", undefined]);
  });
});
