// @vitest-environment jsdom
// A run's subagents as the page draws them: one tree, each row its status, task, profile and duration; a refused row
// says its message; a row opens its session's detail in place, and a child Omega run's row links to that run's view.
// A run that started no subagents says so. The tree is one tab stop (roving), and nothing shows a command, an
// argument or env.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioSubagent } from "@omega/studio-protocol/client";
import { SubagentsBody, type LoadedSubagents } from "./SubagentsView.js";
import { subagentRows, SUBAGENT_STATUS_WORDS } from "./subagent-rows.js";

const DEPTH = "Subagent not started: this spawn would be depth 3, past the limit of 2. Set maxDepth higher, or Infinity, to allow deeper chains.";
const at = (ms: number) => new Date(Date.parse("2026-11-22T10:00:00.000Z") + ms).toISOString();

function node(fields: Partial<StudioSubagent> & Pick<StudioSubagent, "id" | "status">): StudioSubagent {
  return {
    sessionId: fields.id, parentSessionId: null, task: null, profileName: null, runtime: "shell", startedAt: at(0), endedAt: at(400), durationMs: 400,
    exitCode: 0, code: null, message: null, childRunId: null, children: [], outputPreview: null, outputRecorded: false, startedByTool: false, ...fields
  };
}

const grandchild = node({ id: "s_g", status: "finished", parentSessionId: "s_b", task: "Check one clause", profileName: "Clause", durationMs: 150 });
const refused = node({
  id: "s_x", status: "refused", parentSessionId: "s_g", task: "Go one level deeper", profileName: "Clause", startedAt: null, endedAt: at(12), durationMs: null,
  exitCode: null, code: "subagent_depth_limit", message: DEPTH
});
const TREE: readonly StudioSubagent[] = [
  node({ id: "s_a", status: "finished", task: "Read the refund numbers", profileName: "Numbers", durationMs: 400 }),
  node({ id: "s_b", status: "finished", task: "Read the refund policy", profileName: "Policy", runtime: "omega", durationMs: 1_250, childRunId: "run_child_b", children: [{ ...grandchild, children: [refused] }] })
];
const ready = (subagents: readonly StudioSubagent[]): LoadedSubagents => ({ state: "ready", subagents });
const render = (loaded: LoadedSubagents) => renderToStaticMarkup(<SubagentsBody loaded={loaded} entryId="research" />);

describe("the Subagents tree", () => {
  it("renders the four rows with their statuses, tasks, profiles and durations", () => {
    const rows = subagentRows(TREE);
    expect(rows.map((row) => [row.depth, row.node.id, row.node.status])).toEqual([[0, "s_a", "finished"], [0, "s_b", "finished"], [1, "s_g", "finished"], [2, "s_x", "refused"]]);
    const html = render(ready(TREE));
    const doc = new DOMParser().parseFromString(html, "text/html");
    const items = [...doc.querySelectorAll('[role="treeitem"]')];
    expect(items.map((item) => item.getAttribute("data-status"))).toEqual(["finished", "finished", "finished", "refused"]);
    expect(items.map((item) => item.getAttribute("aria-level"))).toEqual(["1", "1", "2", "3"]);
    const text = items.map((item) => item.textContent ?? "");
    expect(text[0]).toContain("Finished");
    expect(text[0]).toContain("Read the refund numbers");
    expect(text[0]).toContain("Numbers");
    expect(text[0]).toContain("400 ms");
    expect(text[1]).toContain("1.3 s");
    expect(text[3]).toContain("Refused");
    expect(doc.querySelector('[role="tree"]')?.getAttribute("aria-label")).toBe("Subagents");
  });

  it("the refused row shows its message", () => {
    const doc = new DOMParser().parseFromString(render(ready(TREE)), "text/html");
    const row = doc.querySelector('[role="treeitem"][data-status="refused"]')!;
    expect(row.textContent).toContain(DEPTH);
    expect(row.textContent).toContain("Not started");
  });

  it("the empty state shows", () => {
    expect(render(ready([]))).toContain("This run started no subagents.");
    expect(render({ state: "failed", message: "No turn is selected." })).toContain("No turn is selected.");
  });

  it("each status reads in plain words", () => {
    expect(SUBAGENT_STATUS_WORDS).toEqual({
      running: "Running", finished: "Finished", failed: "Failed", timed_out: "Timed out", cancelled: "Stopped", refused: "Refused",
      interrupted: "Still running when the turn ended"
    });
  });

  it("a row opens its session detail, a child Omega run links to its run view, and the tree is one tab stop", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => { root.render(<SubagentsBody loaded={ready(TREE)} entryId="research" />); });
    const items = [...host.querySelectorAll<HTMLLIElement>('[role="treeitem"]')];
    expect(items.map((item) => item.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(items.map((item) => item.getAttribute("aria-expanded"))).toEqual([null, "true", "true", null]);
    items[0]!.focus();
    await act(async () => { items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(document.activeElement).toBe(items[1]);
    expect(items.map((item) => item.tabIndex)).toEqual([-1, 0, -1, -1]);
    await act(async () => { items[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(items[1]!.getAttribute("aria-selected")).toBe("true");
    const detail = host.querySelector('[data-testid="subagent-detail"]')!;
    expect(detail.textContent).toContain("Policy");
    expect(detail.textContent).toContain("omega");
    const link = detail.querySelector<HTMLAnchorElement>("a.subagent-open-run")!;
    expect(link.textContent).toBe("Open this run");
    expect(link.getAttribute("href")).toBe("#/e/research?run=run_child_b");
    await act(async () => { items[3]!.click(); });
    const refusedDetail = [...host.querySelectorAll('[data-testid="subagent-detail"]')].at(-1)!;
    expect(refusedDetail.textContent).toContain("subagent_depth_limit");
    expect(host.querySelectorAll("a.subagent-open-run")).toHaveLength(1);
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it("says nothing of commands, arguments or env, and uses none of the banned words", () => {
    const html = render(ready(TREE)).toLowerCase();
    const banned = "command|args|env| n·ow |previou·sly|no lon·ger|fix·ed|nev·er|alw·ays|host·ed".replaceAll("·", "").split("|");
    for (const word of banned) {
      expect(html.includes(word), word).toBe(false);
    }
  });
});
