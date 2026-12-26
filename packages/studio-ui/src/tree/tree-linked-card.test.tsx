// @vitest-environment jsdom
// A link to a task of a tree (`node=`) opens before the tree is read: its card comes into view once it is drawn.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StudioTreeFold } from "@omega/studio-protocol/client";
import { TaskTreeCanvas } from "./TaskTreeCanvas.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = (id: string, parentId: string | null) => ({
  id,
  parentId,
  goal: `Goal ${id}`,
  status: "verified",
  attempts: 1,
  assignee: null,
  verdict: "pass",
  revised: false,
});
const tree = (...nodes: ReadonlyArray<ReturnType<typeof task>>) =>
  ({ tree: "t", rootId: "n1", nodes, events: nodes.length }) as unknown as StudioTreeFold;
const TASKS = [task("n1", null), task("n2", "n1"), task("n3", "n1")];

let root: Root;
let host: HTMLElement;
const shown: string[] = [];
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("CSS", { escape: (value: string) => value }); // jsdom has none
  shown.length = 0;
  Element.prototype.scrollIntoView = function (this: HTMLElement) {
    shown.push(this.dataset.treeNodeId ?? this.tagName);
  };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
});
const show = (fold: StudioTreeFold, selected: string | undefined) =>
  act(async () =>
    root.render(
      <TaskTreeCanvas
        fold={fold}
        selectedNodeId={selected}
        onSelect={() => undefined}
        empty="No tasks."
      />,
    ),
  );

it("brings a linked card into view once the tree that holds it is drawn, and not again as the tree grows", async () => {
  await show(tree(), "n2");
  expect(shown).toEqual([]);
  await show(tree(TASKS[0]!), "n2");
  expect(shown).toEqual([]);
  await show(tree(TASKS[0]!, TASKS[1]!), "n2");
  expect(shown).toEqual(["n2"]);
  await show(tree(...TASKS), "n2");
  expect(shown).toEqual(["n2"]);
  await show(tree(...TASKS), "n3");
  expect(shown).toEqual(["n2", "n3"]);
  await show(tree(...TASKS), undefined);
  expect(shown).toEqual(["n2", "n3"]);
});
