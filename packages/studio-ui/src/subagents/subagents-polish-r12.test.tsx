// @vitest-environment jsdom
// Round 12 of the subagent tree (jsdom component tests, not browser evidence).
// (d) The chip and its shortcut hint stay together as one unit, so the hint does not wrap alone onto its own line.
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

const { SubagentChip } = await import("./subagent-chip.js");


function finished(id: string): StudioSubagent {
  return { id, sessionId: id, parentSessionId: null, task: `Task of ${id}`, profileName: "Reviewer", runtime: "shell", status: "finished",
    startedAt: "2026-11-24T10:00:01.000Z", endedAt: "2026-11-24T10:00:05.000Z", durationMs: 4_000, exitCode: null, code: null, message: null,
    childRunId: null, outputPreview: null, outputRecorded: false, startedByTool: true, children: [] };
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

describe("the chip and its shortcut hint", () => {
  it("sit in one group that stays together when the row wraps", async () => {
    held.trees = { run_1: { subagents: [finished("s_1")], nodes: [] } };
    const page = await render(<SubagentChip runId="run_1" status="succeeded" onOpen={() => undefined} />);
    const button = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]')!;
    const hint = page.querySelector('[data-testid="subagent-chip-key"]')!;
    expect(button.parentElement?.getAttribute("data-testid")).toBe("subagent-chip-group");
    expect(hint.parentElement).toBe(button.parentElement);
  });
});
