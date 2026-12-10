// A middle step's saved point reads as the agent's own state first: the run's records (steps, child runs, their
// checkpoints, graph fingerprints, supersteps) and runtime ids (tool_call_…) sit behind Raw, one tap away. Long values
// wrap in the narrow history column instead of scrolling sideways, and a long value can be copied whole.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioHistoryPage } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { HistoryValue } from "./HistoryValue.js";
import { CLAMP_CHARACTERS, CLAMP_LINES } from "./history-value.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

const toolCall = "tool_call_7849a64c-2b43-4a37-9560-8e1eb4ff3dc9";
const childCheckpoint = "workflow_checkpoint_8574d2a1-1c0e-4c7a-9f53-0b6f2b1e9a77";
const state = {
  input: { topic: "refunds", depth: 2 },
  nodes: {
    input: { topic: "refunds", depth: 2 },
    research: { name: "STUDIO_FIXTURE_VAR", content: { name: "STUDIO_FIXTURE_VAR", value: "[redacted]" } },
    echo: { id: toolCall, name: "echo_env", ok: true }
  },
  steps: [
    { nodeId: "input", status: "succeeded", superstep: 0 },
    { nodeId: "research", status: "succeeded", superstep: 1, childRuns: [{ runId: "workflow_run_child", status: "succeeded", agentRuns: 0,
      checkpoints: [{ id: childCheckpoint, phase: "after_superstep", superstep: 0, createdAt: "2026-11-25T18:34:08.555Z", graphFingerprint: "sha256:fingerprint-of-deep",
        completedNodeIds: ["input"], state: { input: { topic: "refunds" } } }] }] }
  ]
};
const page: StudioHistoryPage = { order: "newest_first", before: null, items: [{ runId: "run-1", threadId: "t", checkpoint: {
  id: "cp-1", createdAt: "2026-11-25T18:34:09Z", superstep: 1, phase: "after_superstep", state,
  completedNodeIds: ["research"], scheduledNodeIds: ["final"], nextNodeIds: ["final"], matchedEdgeIds: [] } }] };

let host: ActionHost | undefined;
beforeEach(() => { connectionState.connection.call.mockImplementation((cb: (c: unknown) => unknown) => cb({ threadHistory: async () => page })); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
const details = () => renderToStaticMarkup(<>{controls(host!.tree, "thread-history-checkpoint")[0]}</>).split("</summary>")[1]!;
const words = (markup: string) => markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
async function mount() {
  host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="e" runId="run-1" run={undefined} threadId="t" focus={undefined} />);
  await host.settle();
}
const css = readFileSync(new URL("./history-value.css", import.meta.url), "utf8");
const rule = (selector: string) => new RegExp(`${selector.replace(/[.]/g, "\\.")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";

describe("a saved point's state, the agent's own first", () => {
  it("shows the node outputs and input as indented fields, and leaves the run's records and runtime ids to Raw", async () => {
    await mount();
    const first = renderToStaticMarkup(<>{controls(host!.tree, "history-state-field")}</>);
    expect(words(first)).toContain("research");
    expect(words(first)).toContain("content name STUDIO_FIXTURE_VAR");
    expect(words(first)).toContain("echo_env");
    expect(first).toContain("<dt>content</dt>");
    for (const internal of ["checkpoints", "graphFingerprint", "agentRuns", "childRuns", childCheckpoint, toolCall, "superstep"]) expect(first, internal).not.toContain(internal);
    expect(details()).not.toContain("<dt>steps</dt>");
    // Nothing is lost: the hint names what Raw holds.
    expect(words(controls(host!.tree, "history-runtime-hint").map((hint) => renderToStaticMarkup(<>{hint}</>)).join(""))).toMatch(/steps.*Raw|Raw.*steps/);
  });

  it("shows every runtime field after one tap on Raw", async () => {
    await mount();
    click(host!, "thread-history-raw", 0);
    const raw = details();
    for (const internal of ["graphFingerprint", "checkpoints", childCheckpoint, toolCall]) expect(raw, internal).toContain(internal);
  });
});

describe("a long value in the narrow column", () => {
  it("wraps long JSON in place: no sideways scroll, no scroll box of its own", () => {
    const json = rule(".history-value-json");
    expect(json).toMatch(/white-space:\s*pre-wrap/);
    expect(json).toMatch(/overflow-wrap:\s*anywhere/);
    expect(json).not.toMatch(/overflow:\s*auto/);
    expect(json).not.toMatch(/max-height/);
    expect(rule(".history-value-text")).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it("offers Copy on long JSON, which copies the whole value even while it is folded", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const value = { a: { b: { c: { d: Array.from({ length: CLAMP_LINES + 4 }, (_, index) => ({ id: `${childCheckpoint}-${index}` })) } } } };
    host = new ActionHost(() => <HistoryValue label="checkpoints" value={value} />);
    const copy = () => controls(host!.tree, "history-value-copy")[0]!;
    expect(copy().props.children).toBe("Copy");
    expect((copy().props as Record<string, unknown>)["aria-label"]).toMatch(/^Copy the .*checkpoints$/);
    click(host, "history-value-copy");
    await host.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]![0]).toContain(`${childCheckpoint}-${CLAMP_LINES + 3}`);
    expect(copy().props.children).toBe("Copied");
  });

  it("offers Copy on long text, with the full text", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const long = `${"word ".repeat(CLAMP_CHARACTERS / 5)}tail-end`;
    host = new ActionHost(() => <HistoryValue label="answer" value={long} />);
    click(host, "history-value-copy");
    await host.settle();
    expect(writeText).toHaveBeenCalledWith(long);
  });

  it("keeps short values plain, with no Copy", () => {
    host = new ActionHost(() => <HistoryValue label="answer" value="Hello" />);
    expect(controls(host.tree, "history-value-copy")).toHaveLength(0);
  });
});
