import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioHistoryPage } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

function saved(id: string, runId: string, superstep: number, phase: "after_superstep" | "finished" | "waiting", completed: string[], next: string[]): StudioCheckpointState {
  return { runId, threadId: "t", checkpoint: { id, createdAt: "2026-01-01T15:36:00Z", superstep, phase,
    state: { answer: "Hello there", nodes: { route: { next: "fast" } }, count: 3 }, completedNodeIds: completed, scheduledNodeIds: next, nextNodeIds: next, matchedEdgeIds: [] } };
}
const page: StudioHistoryPage = { order: "newest_first", before: null, items: [
  saved("checkpoint-secret-2", "run-secret-abc", 1, "after_superstep", ["route"], ["fast_lane"]),
  saved("checkpoint-secret-1", "run-secret-abc", 0, "after_superstep", ["input"], ["route"])
] };
let host: ActionHost | undefined;
beforeEach(() => { connectionState.connection.call.mockImplementation((cb: (c: unknown) => unknown) => cb({ threadHistory: async () => page })); });
afterEach(() => { host?.unmount(); host = undefined; });
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
async function mount() {
  host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="e" runId="run-secret-abc" run={undefined} threadId="t" focus={undefined} />);
  await host.settle();
}
const details = (index = 0) => renderToStaticMarkup(<>{controls(host!.tree, "thread-history-checkpoint")[index]}</>).split("</summary>")[1]!;

describe("history details", () => {
  it("shows labelled fields: turn, step, time, next node and each state field", async () => {
    await mount();
    const text = details(0).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
    for (const label of ["Turn", "Step", "Saved at", "Next node", "answer", "count"]) expect(text).toContain(label);
    expect(text).toContain("Fast lane");
    expect(text).toContain("Hello there");
    expect(details(0)).toContain("<dl");
  });

  it("shows each state value as a labelled value, nested objects as labelled lines, not JSON", async () => {
    await mount();
    const fields = controls(host!.tree, "history-state-field").slice(0, 3).map((field) => renderToStaticMarkup(<>{field}</>));
    expect(fields).toHaveLength(3);
    expect(fields[0]).toContain("Hello there");
    expect(fields[1]).toContain("<dt>route</dt>");
    expect(fields[1]).toContain("<dt>next</dt>");
    expect(fields[1]).toContain("fast");
    expect(fields[2]).toContain(">3<");
    for (const field of fields) { expect(field).not.toContain("&quot;"); expect(field).not.toContain("{"); }
  });

  it("keeps ids out of the summary and offers Copy id", async () => {
    await mount();
    expect(html().replace(/<\/summary>.*?<\/details>/gs, "</summary></details>")).not.toContain("run-secret-abc");
    expect(html()).not.toContain("checkpoint-secret");
    expect(controls(host!.tree, "thread-history-copy-id")).toHaveLength(2);
  });

  it("keeps the raw JSON behind a Raw toggle", async () => {
    await mount();
    const raw = () => renderToStaticMarkup(controls(host!.tree, "thread-history-raw-value")[0]!);
    expect(raw()).toContain('hidden=""');
    const toggle = renderToStaticMarkup(<>{controls(host!.tree, "thread-history-raw")[0]}</>);
    expect(toggle).toContain(">Raw<");
    expect(toggle).toContain('aria-expanded="false"');
    click(host!, "thread-history-raw", 0);
    expect(raw()).toContain("&quot;answer&quot;: &quot;Hello there&quot;");
    expect(raw()).not.toContain('hidden=""');
    expect(renderToStaticMarkup(<>{controls(host!.tree, "thread-history-raw")[0]}</>)).toContain('aria-expanded="true"');
  });

  it("offers to load oversized JSON outside the collapsed point", async () => {
    const item = page.items[0]!;
    const large = { ...item, checkpoint: { ...item.checkpoint, state: { answer: "x".repeat(256 * 1024 + 1) } } };
    connectionState.connection.call.mockImplementation((cb: (c: unknown) => unknown) => cb({ threadHistory: async () => ({ ...page, items: [large] }) }));
    await mount();
    const point = controls(host!.tree, "thread-history-checkpoint")[0]!;
    expect(controls(point, "thread-history-large-value")).toHaveLength(0);
    const disclosure = controls(host!.tree, "thread-history-large-value")[0]!;
    const markup = renderToStaticMarkup(disclosure);
    expect(markup).toContain("Large value");
    expect(markup).toContain(">Load<");
    expect(markup).not.toContain("x".repeat(100));
  });

  it("loads lazily from the registry so the first page does not carry the drawer", async () => {
    const { threadHistoryDrawer } = await import("./thread-history-menu.js");
    expect(threadHistoryDrawer.id).toBe("thread-history");
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./thread-history-menu.ts", import.meta.url), "utf8");
    expect(source).toMatch(/import\("\.\/ThreadHistoryDrawer\.js"\)/);
    const registry = readFileSync(new URL("../app/registry.ts", import.meta.url), "utf8");
    expect(registry).not.toMatch(/from "\.\.\/threads\/ThreadHistoryDrawer\.js"/);
    expect(registry).not.toMatch(/from "\.\.\/compare\/CheckpointCompare\.js"/);
    expect(registry).not.toMatch(/from "\.\.\/compare\/CompareDrawer\.js"/);
    // Before its code has loaded the drawer is its frame, with a Close.
    const Shell = (threadHistoryDrawer.Drawer as unknown as { readonly shell: { readonly Shell: (props: Record<string, unknown>) => ReactElement } }).shell.Shell;
    const frame = renderToStaticMarkup(<Shell close={() => undefined} entryId="e" runId={undefined} run={undefined} threadId="t" focus={undefined} failed={false} />);
    expect(frame).toContain('aria-label="Thread state history"');
    expect(frame).toContain("Loading thread state history");
    expect(frame).toContain('data-testid="thread-history-close"');
  });

  it("makes every history control at least 44 px tall", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("./threads.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.thread-history-dock \.text-button[^{]*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.thread-history-dock \.button[^{]*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.thread-history-dock summary[^{]*\{[^}]*min-height:\s*44px/);
  });
});
