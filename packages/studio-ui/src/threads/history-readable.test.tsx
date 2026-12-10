// A saved point's Details stay readable in the narrow history dock: nested values stack under their label instead of
// each level taking its own label column, internal ids stay out of the first view, and Raw keeps the whole record.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioHistoryPage } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { HistoryValue } from "./HistoryValue.js";
import { MAX_DEPTH, readableValue } from "./history-value.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

const barrier = { base: { latest: "seed" }, contributions: [
  { nodeId: "write", order: 0, update: null },
  { nodeId: "review", order: 1, update: { draft: "A long reply that the reviewer wrote for the customer" } }
] };
const state = { answer: "Hello", stateBarrier: barrier, nodes: { write: { runtimeRunId: "workflow_run_secret", text: "Done" } } };
const page: StudioHistoryPage = { order: "newest_first", before: null, items: [{ runId: "run-1", threadId: "t", checkpoint: {
  id: "cp-1", createdAt: "2026-01-01T15:36:00Z", superstep: 1, phase: "after_superstep", state, completedNodeIds: ["write"], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] } }] };

let host: ActionHost | undefined;
beforeEach(() => { connectionState.connection.call.mockImplementation((cb: (c: unknown) => unknown) => cb({ threadHistory: async () => page })); });
afterEach(() => { host?.unmount(); host = undefined; });
const css = readFileSync(new URL("./history-value.css", import.meta.url), "utf8");
const details = () => renderToStaticMarkup(<>{controls(host!.tree, "thread-history-checkpoint")[0]}</>).split("</summary>")[1]!;
async function mount() {
  host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="e" runId="run-1" run={undefined} threadId="t" focus={undefined} />);
  await host.settle();
}

describe("history details layout", () => {
  it("stacks a nested value under its label so deep levels keep the width", () => {
    // Every level used to add its own label column; three levels left the value a few characters wide.
    expect(css).toMatch(/\.history-value-fields\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });

  it("lays a list of records out as labelled rows, not one compact JSON line", () => {
    const markup = renderToStaticMarkup(<HistoryValue label="contributions" value={barrier.contributions} />);
    expect(markup).toContain("<dt>nodeId</dt>");
    expect(markup).toContain("<dt>update</dt>");
    expect(markup).not.toContain("&quot;");
    expect(markup).not.toContain('{"');
  });

  it("lists a record's own fields without the runtime ids (display only: Raw shows them)", () => {
    const fields = readableValue(state.nodes.write);
    expect(fields).toEqual({ kind: "fields", fields: [{ label: "text", value: "Done" }] });
  });

  it("leaves the runtime ids out of the indented JSON a record past MAX_DEPTH reads as, too", () => {
    const deep = readableValue({ text: "Done", runtimeTraceId: "trace-display-only", nested: { stateBarrier: barrier } }, MAX_DEPTH);
    expect(deep).toEqual({ kind: "json", text: JSON.stringify({ text: "Done", nested: {} }, null, 2) });
  });
});

describe("history details state", () => {
  it("hides internal fields in the first view and keeps them under Raw", async () => {
    await mount();
    const fields = renderToStaticMarkup(<>{controls(host!.tree, "history-state-field")}</>);
    expect(fields).toContain("Hello");
    expect(fields).not.toContain("stateBarrier");
    expect(fields).not.toContain("runtimeRunId");
    expect(fields).not.toContain("workflow_run_secret");
    click(host!, "thread-history-raw", 0);
    expect(details()).toContain("stateBarrier");
    expect(details()).toContain("runtimeRunId");
  });
});
