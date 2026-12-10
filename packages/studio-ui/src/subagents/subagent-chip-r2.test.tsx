// @vitest-environment jsdom
// A turn whose run started subagents says so on the turn: "4 subagents · 1 refused" (every session in the tree, its
// own spawns included; the refused part only when some were refused). One click, or Enter, opens the Subagents
// drawer. A run with none, a trace that cannot be read, or a server without the trace read shows no chip.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioSubagent } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ capabilities: ["runs", "trace"] as string[], subagents: [] as unknown[], reads: [] as string[], fail: false }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: held.capabilities }; }, call: (work: (api: unknown) => Promise<unknown>) => work({})
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => {
    held.reads.push(runId);
    if (held.fail) throw new Error("trace read failed");
    return { runId, subagents: held.subagents };
  })
}));

const { SubagentChip, subagentChipWords, subagentCounts } = await import("./subagent-chip.js");

function node(id: string, status: StudioSubagent["status"], children: StudioSubagent[] = []): StudioSubagent {
  return { id, sessionId: id, parentSessionId: null, task: null, profileName: null, runtime: "shell", status, startedAt: null, endedAt: null,
    durationMs: null, exitCode: null, code: null, message: null, childRunId: null, outputPreview: null, outputRecorded: false, startedByTool: false, children };
}
const TREE = [node("a", "finished", [node("c", "finished")]), node("b", "finished"), node("d", "refused")];

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.capabilities = ["runs", "trace"]; held.subagents = []; held.reads = []; held.fail = false;
});

async function mount(onOpen: (runId: string) => void, status = "succeeded"): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<SubagentChip runId="run_7" status={status} onOpen={onOpen} />); });
  await act(async () => { await Promise.resolve(); });
  return host;
}

describe("the turn's subagent chip", () => {
  it("counts every session of the tree, its own spawns too, and the refused ones", () => {
    expect(subagentCounts(TREE)).toEqual({ total: 4, refused: 1, running: 0 });
    expect(subagentChipWords({ total: 4, refused: 1 })).toBe("4 subagents · 1 refused");
    expect(subagentChipWords({ total: 3, refused: 0 })).toBe("3 subagents");
    expect(subagentChipWords({ total: 1, refused: 0 })).toBe("1 subagent");
    expect(subagentChipWords({ total: 2, refused: 2 })).toBe("2 subagents · 2 refused");
  });

  it("reads children only as the tree's own field", () => {
    const sneaky = Object.create({ children: [node("x", "refused")] }) as StudioSubagent;
    Object.assign(sneaky, { id: "y", status: "finished" });
    expect(subagentCounts([sneaky])).toEqual({ total: 1, refused: 0, running: 0 });
  });

  it("renders the counts on the turn, and a click or Enter opens the Subagents drawer for the turn's run", async () => {
    held.subagents = TREE;
    const opened: string[] = [];
    const page = await mount((runId) => opened.push(runId));
    const chip = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]');
    expect(chip).not.toBeNull();
    expect(chip!.tagName).toBe("BUTTON");
    expect(chip!.textContent).toBe("4 subagents · 1 refused");
    expect(chip!.getAttribute("aria-haspopup")).toBe("dialog");
    expect(held.reads).toEqual(["run_7"]);
    await act(async () => { chip!.click(); });
    expect(opened).toEqual(["run_7"]);
  });

  it("shows nothing for a run with no subagents, a failed read, or a server without the trace read", async () => {
    expect((await mount(() => undefined)).querySelector('[data-testid="subagent-chip"]')).toBeNull();
    await act(async () => { root!.unmount(); }); root = undefined;
    held.fail = true; held.subagents = TREE;
    expect((await mount(() => undefined)).querySelector('[data-testid="subagent-chip"]')).toBeNull();
    await act(async () => { root!.unmount(); }); root = undefined;
    held.fail = false; held.capabilities = ["runs"]; held.reads = [];
    expect((await mount(() => undefined)).querySelector('[data-testid="subagent-chip"]')).toBeNull();
    expect(held.reads).toEqual([]);
  });

  it("reads the tree again when the turn's status changes", async () => {
    held.subagents = [node("a", "running")];
    const page = await mount(() => undefined, "running");
    expect(page.querySelector('[data-testid="subagent-chip"]')!.textContent).toBe("1 subagent · 1 still running");
    held.subagents = TREE;
    await act(async () => { root!.render(<SubagentChip runId="run_7" status="succeeded" onOpen={() => undefined} />); });
    await act(async () => { await Promise.resolve(); });
    expect(page.querySelector('[data-testid="subagent-chip"]')!.textContent).toBe("4 subagents · 1 refused");
  });
});
