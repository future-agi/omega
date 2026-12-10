import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { TodoPanel } from "./TodoPanel.js";
import { defaultTuiTheme } from "../theme.js";
import { foldSocietyTree } from "../../../society/fold-tree.js";
import { todoModelFromSocietyTree, type TodoModel } from "../todo-feed.js";

describe("TodoPanel (W2-04 — thin shell over the receipt-fed todo model)", () => {
  it("renders the compact plan line from a RECORDED execution event stream (no engine present)", () => {
    const model = todoModelFromSocietyTree(
      foldSocietyTree([
        { kind: "plan", nodeId: "root", title: "fix the parser" },
        { kind: "plan", nodeId: "n1", parentId: "root", title: "scan repo" },
        { kind: "plan", nodeId: "n2", parentId: "root", title: "patch parser" },
        { kind: "plan", nodeId: "n3", parentId: "root", title: "run suite" },
        { kind: "agent.start", nodeId: "n1", agentId: "a1", label: "scout" },
        { kind: "agent.end", nodeId: "n1", agentId: "a1", ok: true },
        { kind: "rollup", nodeId: "n1", summary: "ok" },
        { kind: "agent.start", nodeId: "n2", agentId: "a2", label: "coder" },
      ]),
    )!;
    const frame = render(<TodoPanel theme={defaultTuiTheme} model={model} />).lastFrame() ?? "";
    expect(frame).toContain("▾ plan 1/3");
    expect(frame).toContain("✓ scan repo");
    expect(frame).toContain("⟳ patch parser");
    expect(frame).toContain("○ run suite");
    expect(frame).not.toContain("restored");
  });

  it("a resumed model carries its provenance tail; an empty model renders nothing", () => {
    const resumed: TodoModel = {
      source: "resumed",
      steps: [{ id: "n1", title: "scan repo", state: "done" }],
      doneCount: 1,
      totalCount: 1,
    };
    const frame = render(<TodoPanel theme={defaultTuiTheme} model={resumed} />).lastFrame() ?? "";
    expect(frame).toContain("▾ plan 1/1");
    expect(frame).toContain("restored");
    const empty: TodoModel = { source: "live", steps: [], doneCount: 0, totalCount: 0 };
    expect(render(<TodoPanel theme={defaultTuiTheme} model={empty} />).lastFrame() ?? "").toBe("");
  });

  it("marks newly added and retargeted steps", () => {
    const model: TodoModel = {
      source: "live",
      steps: [
        { id: "n1", title: "scan repo", state: "done" },
        { id: "n2", title: "patch parser", state: "running", change: "revised" },
        { id: "n3", title: "recheck edge cases", state: "pending", change: "added" },
      ],
      doneCount: 1,
      totalCount: 3,
    };
    const frame = render(<TodoPanel theme={defaultTuiTheme} model={model} />).lastFrame() ?? "";
    expect(frame).toContain("+ ○ recheck edge cases");
    expect(frame).toContain("~ ⟳ patch parser");
    expect(frame).toMatch(/·\s+✓ scan repo/);
  });
});
