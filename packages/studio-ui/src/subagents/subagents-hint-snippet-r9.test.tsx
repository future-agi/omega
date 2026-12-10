// @vitest-environment jsdom
// Round 9 of the subagent tree. The chip shows its shortcut beside it at rest. The empty panel for spawn calls that no
// approval hook could answer gives the line to change, with a Copy button; a spawn call a person rejected gets none.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent, StudioTraceNode } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ trees: {} as Record<string, { subagents: unknown[]; nodes: unknown[] }> }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => {
    const tree = held.trees[runId] ?? { subagents: [], nodes: [] };
    return { runId, status: "succeeded", live: false, endedAt: "2026-11-24T10:00:09.000Z", subagents: tree.subagents, nodes: tree.nodes };
  })
}));
vi.mock("../interrupts/DecisionCard.js", () => ({ DecisionCard: () => <div data-testid="decision-card" /> }));

const view = await import("./SubagentsView.js");
const { SubagentChip } = await import("./subagent-chip.js");

const SNIPPET = "export const app = (studio: ReturnType<typeof studioRuntimeHooks>) => createOmega({ ...studio, agents: [lead], providers, trace });";
const NO_HANDLER = JSON.stringify({ approval: "rejected", reason: "Tool approval is required, but no approval handler is configured." });

function finished(id: string): StudioSubagent {
  return { id, sessionId: id, parentSessionId: null, task: `Task of ${id}`, profileName: "Reviewer", runtime: "shell", status: "finished",
    startedAt: "2026-11-24T10:00:01.000Z", endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000, exitCode: null, code: null, message: null,
    childRunId: null, outputPreview: null, outputRecorded: false, startedByTool: true, children: [] };
}
function toolCall(callId: string, error: string | null): StudioTraceNode {
  return { kind: "tool", id: `tool:${callId}`, seq: 1, at: "2026-11-24T10:00:00.000Z", call: { callId, toolName: "subagent_session_start", source: "model",
    tag: "destructive", status: "not-run", startedAt: null, durationMs: null, progress: [], error, arguments: null } } as unknown as StudioTraceNode;
}
function wait(interruptId: string, decision: "approve" | "reject" | null): StudioTraceNode {
  return { kind: "wait", id: `wait:${interruptId}`, parentId: null, nodeId: "agent", occurrence: 1, waitKind: "tool", label: "subagent_session_start",
    decision, withdrawn: false } as unknown as StudioTraceNode;
}

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.trees = {};
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

async function render(element: ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
  return host;
}
const drawer = (): ReactElement => <view.SubagentsDrawer close={() => undefined} entryId="lead" runId="run_2" run={undefined} threadId="thread_1" focus={undefined} />;

describe("the chip's shortcut at rest", () => {
  async function chipPage(): Promise<HTMLElement> {
    held.trees = { run_1: { subagents: [finished("s_1")], nodes: [] } };
    return render(<SubagentChip runId="run_1" status="succeeded" onOpen={() => undefined} />);
  }

  it("is written beside the chip with no focus and no hover, hidden from assistive technology", async () => {
    const page = await chipPage();
    const button = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!;
    expect(button).not.toBeNull();
    const hint = page.querySelector('[data-testid="subagent-chip-key"]');
    expect(hint).not.toBeNull();
    expect(hint!.textContent).toBe("Alt+S");
    expect(hint!.getAttribute("aria-hidden")).toBe("true");
    expect(hint!.previousElementSibling).toBe(button);
  });

  it("reads Option+S on a Mac", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const page = await chipPage();
    expect(page.querySelector('[data-testid="subagent-chip-key"]')?.textContent).toBe("Option+S");
  });

  it("stays after the chip takes focus and loses it", async () => {
    const page = await chipPage();
    const button = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!;
    expect(page.querySelector('[data-testid="subagent-chip-key"]')?.textContent).toBe("Alt+S");
    act(() => { button.focus(); });
    expect(page.querySelector('[data-testid="subagent-chip-key"]')?.textContent).toBe("Alt+S");
    act(() => { button.blur(); });
    expect(page.querySelector('[data-testid="subagent-chip-key"]')?.textContent).toBe("Alt+S");
  });
});

describe("the not-allowed panel's snippet", () => {
  it("shows the line to change inside the empty panel, with the prose and the docs link", async () => {
    held.trees = { run_2: { subagents: [], nodes: [toolCall("c2", NO_HANDLER)] } };
    const page = await render(drawer());
    const empty = page.querySelector('[data-testid="subagents-empty"]')!;
    const code = empty.querySelector('code[data-testid="subagents-fix-snippet"]');
    expect(code).not.toBeNull();
    expect(code!.textContent).toBe(SNIPPET);
    expect(empty.textContent).toContain("Studio's hooks");
    expect([...empty.querySelectorAll("a")].some((a) => a.textContent?.includes("How subagents reach Studio"))).toBe(true);
  });

  it("copies exactly the snippet and then says Copied", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    held.trees = { run_2: { subagents: [], nodes: [toolCall("c2", NO_HANDLER)] } };
    const page = await render(drawer());
    const empty = page.querySelector('[data-testid="subagents-empty"]')!;
    const copy = [...empty.querySelectorAll("button")].find((button) => button.textContent === "Copy");
    expect(copy).toBeDefined();
    await act(async () => { copy!.click(); });
    for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(SNIPPET);
    expect([...empty.querySelectorAll("button")].some((button) => button.textContent === "Copied")).toBe(true);
  });

  it("shows no snippet when a person rejected every spawn call", async () => {
    held.trees = { run_2: { subagents: [], nodes: [toolCall("c1", JSON.stringify({ approval: "rejected", reason: "not today" })), wait("c1", "reject")] } };
    const page = await render(drawer());
    expect(page.querySelector('[data-testid="subagents-empty"]')!.textContent).toContain("You rejected 1 spawn call: not today");
    expect(page.querySelector('[data-testid="subagents-fix-snippet"]')).toBeNull();
  });
});
