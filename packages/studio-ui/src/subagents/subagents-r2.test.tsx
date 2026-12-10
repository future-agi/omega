// @vitest-environment jsdom
// The Subagents panel, round 2: a tree you can walk and fold with the arrow keys (Left to the parent, Right into the
// children), Esc that closes an open row's details before the panel, focus that moves into the tree on open (or to the
// row a link names), a child's "Started by", a refused row without "Ended", what a subagent returned where the trace
// keeps it, and an empty state that points to the docs.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent } from "@omega/studio-protocol/client";
import { SubagentsBody, type LoadedSubagents } from "./SubagentsView.js";
import { SUBAGENT_DOCS_OPTIONS_URL, SUBAGENT_DOCS_STUDIO_URL } from "./subagent-docs.js";

const CONCURRENCY = "Subagent not started: 3 subagents are already running for this run, the limit is 3. Wait for one to finish, or set maxConcurrent higher.";
const at = (ms: number) => new Date(Date.parse("2026-11-22T10:00:00.000Z") + ms).toISOString();

function node(fields: Partial<StudioSubagent> & Pick<StudioSubagent, "id" | "status">): StudioSubagent {
  return {
    sessionId: fields.id, parentSessionId: null, task: null, profileName: null, runtime: "shell", startedAt: at(0), endedAt: at(400), durationMs: 400,
    exitCode: 0, code: null, message: null, childRunId: null, children: [], outputPreview: null, outputRecorded: false, startedByTool: false, ...fields
  };
}

const child = node({
  id: "s_t", status: "finished", parentSessionId: "s_r", task: "Run the tests", profileName: "Test runner", durationMs: 1_000, startedByTool: true
});
const TREE: readonly StudioSubagent[] = [
  node({
    id: "s_r", status: "finished", task: "Review PR 7: check naming in src/price.ts and the tests beside it", profileName: "Code reviewer", durationMs: 3_000,
    outputRecorded: true, outputPreview: "2 names to change", children: [child]
  }),
  node({ id: "s_l", status: "finished", task: "Lint the diff", profileName: "Linter", durationMs: 2_000 }),
  node({
    id: "s_x", status: "refused", task: "Review PR 7 again", profileName: "Code reviewer", startedAt: null, endedAt: at(12), durationMs: null, exitCode: null,
    code: "subagent_concurrency_limit", message: CONCURRENCY
  })
];
const ready = (subagents: readonly StudioSubagent[]): LoadedSubagents => ({ state: "ready", subagents });

let host: HTMLDivElement | undefined;
let root: Root | undefined;

async function mount(props: { readonly loaded: LoadedSubagents; readonly focus?: string; readonly close?: () => void }): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<SubagentsBody entryId="review" runId="run_1" {...props} />); });
  return host;
}

afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove();
  host = undefined;
  root = undefined;
});

const items = () => [...host!.querySelectorAll<HTMLLIElement>('[role="treeitem"]')];
const row = (id: string) => host!.querySelector<HTMLLIElement>(`[role="treeitem"][data-id="${id}"]`)!;
const press = async (target: Element, key: string) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
};
const detail = (id: string) => row(id).querySelector('[data-testid="subagent-detail"]');

describe("the Subagents tree, round 2", () => {
  it("Left on a child goes to its parent; Left on an open parent folds it; Right unfolds it, then moves to its first child", async () => {
    await mount({ loaded: ready(TREE) });
    expect(row("s_r").getAttribute("aria-expanded")).toBe("true");
    expect(row("s_l").hasAttribute("aria-expanded")).toBe(false);
    row("s_t").focus();
    await press(row("s_t"), "ArrowLeft");
    expect(document.activeElement).toBe(row("s_r"));
    await press(row("s_r"), "ArrowLeft");
    expect(row("s_r").getAttribute("aria-expanded")).toBe("false");
    expect(items().map((item) => item.getAttribute("data-id"))).toEqual(["s_r", "s_l", "s_x"]);
    expect(document.activeElement).toBe(row("s_r"));
    await press(row("s_r"), "ArrowDown");
    expect(document.activeElement).toBe(row("s_l"));
    await press(row("s_l"), "ArrowUp");
    await press(row("s_r"), "ArrowRight");
    expect(row("s_r").getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(row("s_r"));
    await press(row("s_r"), "ArrowRight");
    expect(document.activeElement).toBe(row("s_t"));
  });

  it("the chevron folds a parent's subagents without opening its details", async () => {
    await mount({ loaded: ready(TREE) });
    const chevron = row("s_r").querySelector<HTMLButtonElement>("button.subagent-chevron")!;
    expect(chevron.getAttribute("aria-label")).toBe("Hide its subagents");
    await act(async () => { chevron.click(); });
    expect(row("s_r").getAttribute("aria-expanded")).toBe("false");
    expect(detail("s_r")).toBeNull();
    expect(host!.querySelector('[data-id="s_t"]')).toBeNull();
    expect(row("s_r").querySelector("button.subagent-chevron")!.getAttribute("aria-label")).toBe("Show its subagents");
  });

  it("Esc closes the open row's details first, focus staying on that row, then closes the panel once", async () => {
    const close = vi.fn();
    await mount({ loaded: ready(TREE), close });
    await press(row("s_l"), "Enter");
    expect(detail("s_l")).not.toBeNull();
    row("s_l").focus();
    await press(row("s_l"), "Escape");
    expect(detail("s_l")).toBeNull();
    expect(document.activeElement).toBe(row("s_l"));
    expect(close).not.toHaveBeenCalled();
    await press(row("s_l"), "Escape");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("moves focus into the first row when it opens", async () => {
    await mount({ loaded: ready(TREE) });
    expect(document.activeElement).toBe(items()[0]);
  });

  it("a linked subagent (DrawerProps.focus) is selected, opened and focused", async () => {
    await mount({ loaded: ready(TREE), focus: "s_t" });
    expect(document.activeElement).toBe(row("s_t"));
    expect(row("s_t").tabIndex).toBe(0);
    expect(row("s_t").getAttribute("aria-selected")).toBe("true");
    expect(detail("s_t")).not.toBeNull();
  });

  it("a child's details say who started it", async () => {
    await mount({ loaded: ready(TREE), focus: "s_t" });
    const facts = detail("s_t")!.textContent ?? "";
    expect(facts).toContain("Started by");
    expect(facts).toContain("Code reviewer: Review PR 7");
  });

  it("a refused row's details say when it was refused and link to the limit's docs, with no Ended or Started", async () => {
    await mount({ loaded: ready(TREE), focus: "s_x" });
    const refused = detail("s_x")!;
    const terms = [...refused.querySelectorAll("dt")].map((term) => term.textContent);
    expect(terms).not.toContain("Ended");
    expect(terms).not.toContain("Started");
    expect(terms).not.toContain("Took");
    expect(terms).toContain("Refused at");
    const link = [...refused.querySelectorAll("a")].find((anchor) => anchor.textContent === "How to change the limit")!;
    expect(link.getAttribute("href")).toBe(SUBAGENT_DOCS_OPTIONS_URL);
    expect(SUBAGENT_DOCS_OPTIONS_URL.endsWith("#options")).toBe(true);
  });

  it("a supervisor spawn's details show its exit code and output; a tool-started one says output is not recorded", async () => {
    await mount({ loaded: ready(TREE), focus: "s_r" });
    const direct = detail("s_r")!;
    expect(direct.textContent).toContain("Exit code");
    expect(direct.querySelector('[data-testid="subagent-output"]')!.textContent).toBe("2 names to change");
    await press(row("s_t"), "Enter");
    const tool = detail("s_t")!;
    expect(tool.textContent).toContain("Output is not recorded for subagents started by a tool.");
    expect(tool.querySelector('[data-testid="subagent-output"]')).toBeNull();
    await press(row("s_l"), "Enter");
    expect(detail("s_l")!.textContent).not.toContain("Output is not recorded");
  });

  it("the details copy a link to the subagent", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await mount({ loaded: ready(TREE), focus: "s_l" });
    const copy = [...detail("s_l")!.querySelectorAll("button")].find((button) => button.textContent === "Copy link")!;
    await act(async () => { copy.click(); });
    expect(writeText).toHaveBeenCalledTimes(1);
    const url = String((writeText.mock.calls[0] as unknown[])[0]);
    expect(url).toContain("subagent=s_l");
    expect(url).toContain("run=run_1");
  });

  it("the empty state links to how subagents reach Studio", async () => {
    await mount({ loaded: ready([]) });
    const empty = host!.querySelector('[data-testid="subagents-empty"]')!;
    expect(empty.textContent).toContain("This run started no subagents.");
    expect(empty.textContent).toContain("Subagents appear here when their tools or supervisor record to the app's trace.");
    const link = [...empty.querySelectorAll("a")].find((anchor) => anchor.textContent === "How subagents reach Studio")!;
    expect(link.getAttribute("href")).toBe(SUBAGENT_DOCS_STUDIO_URL);
    expect(SUBAGENT_DOCS_STUDIO_URL.endsWith("#subagents-in-omega-studio")).toBe(true);
  });
});
