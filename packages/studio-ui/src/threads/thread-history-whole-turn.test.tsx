// Deterministic component interactions: the history drawer over a mocked connection; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioClient, StudioHistoryPage } from "@omega/studio-protocol/client";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";
import { ActionHost, click } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState, useLive: () => true }));

function saved(id: string, runId: string, minute: number, superstep: number, completed: readonly string[]): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), superstep, phase: superstep < 0 ? "input" : "after_superstep",
    state: { count: superstep + 1 }, completedNodeIds: [...completed], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
  } } as StudioCheckpointState;
}
// The original turn: four saved points, newest first. A first page of 20 ends after its newest two.
const original = [
  saved("a-final", "run-a", 4, 2, ["input", "research", "final"]),
  saved("a-research", "run-a", 3, 1, ["input", "research"]),
  saved("a-input", "run-a", 2, 0, ["input"]),
  saved("a-start", "run-a", 1, -1, [])
];
const forks = Array.from({ length: 18 }, (_, index) => saved(`fork-${index}`, `run-fork-${Math.floor(index / 2)}`, 100 - index, 0, ["input"]));
const before = saved("b-final", "run-b", 0, 0, ["input"]);
const first: StudioHistoryPage = { order: "newest_first", items: [...forks, original[0]!, original[1]!], before: "a-research" };
const second: StudioHistoryPage = { order: "newest_first", items: [original[2]!, original[3]!, before], before: null };

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
const api = { threadHistory: vi.fn<StudioClient["threadHistory"]>() };
const open = () => new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="entry" runId="run-a" run={undefined} threadId="thread-one" focus={undefined} />);
beforeEach(() => {
  vi.clearAllMocks();
  api.threadHistory.mockImplementation(async (_thread, page) => page?.before === "a-research" ? second : first);
  connectionState.connection.call.mockImplementation((callback: (client: Pick<StudioClient, "threadHistory">) => Promise<StudioHistoryPage>) => callback(api));
});
afterEach(() => { host?.unmount(); host = undefined; });

describe("conversation history pages keep a turn whole", () => {
  it("lists all of a turn's saved points when the first page ends inside it, with the pager after the list", async () => {
    host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="entry" runId="run-a" run={undefined} threadId="thread-one" focus={undefined} />);
    await host.settle();
    const markup = html();
    const sections = markup.split("<section").slice(1);
    const last = sections.at(-1)!;
    expect(last).toContain("4 saved points");
    expect(last.match(/data-testid="thread-history-checkpoint"/g)).toHaveLength(4);
    // Each card names only what finished since the previous point of the same run.
    expect(last).toContain("After Research ·");
    expect(last).not.toContain("Input, Research");
    expect(markup.indexOf('data-testid="thread-history-older"')).toBeGreaterThan(markup.lastIndexOf("</section>"));
    // The next page starts after the turn: nothing is skipped or shown twice.
    click(host, "thread-history-older"); await host.settle();
    const older = html();
    expect(older.match(/data-testid="thread-history-checkpoint"/g)).toHaveLength(1);
    expect(older).toContain("1 saved point");
  });

  it("does not read further when the page already ends on the run's first saved point", async () => {
    const whole: StudioHistoryPage = { order: "newest_first", items: [...forks.slice(0, 16), ...original], before: "a-start" };
    api.threadHistory.mockImplementation(async () => whole);
    host = open();
    await host.settle();
    expect(api.threadHistory).toHaveBeenCalledTimes(1);
    expect(html().split("<section").at(-1)).toContain("4 saved points");
  });

  it("says the last turn continues on the older page when the read for the rest of it fails", async () => {
    api.threadHistory.mockImplementation(async (_thread, page) => { if (page?.before === "a-research") throw new Error("offline"); return first; });
    host = open();
    await host.settle();
    const last = html().split("<section").at(-1)!;
    expect(last).toContain("2 saved points · continues under Older saved points");
    expect(html().split("<section").at(-2)).not.toContain("continues under");
  });
});
