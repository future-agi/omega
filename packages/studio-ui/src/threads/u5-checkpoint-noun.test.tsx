// One noun for one concept: what the server keeps after a step is a "checkpoint" in the UI, as the docs say ("Compare
// checkpoints"). History's own Swap control and the refusal of a saved chat that counts its checkpoints say "checkpoint",
// not "saved point". Deterministic component renders; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type StudioCheckpointState, type StudioClient, type StudioHistoryPage } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";
import { CHAT_FILE_TOO_LARGE } from "./chat-file.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread-one": {
  lastRunId: "run-newer", lastRunStatus: "succeeded", runs: ["run-older", "run-newer"].map((id) => ({ id, status: "succeeded", toolCallWaiting: false })) } } } }) }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "unreachable" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

function saved(id: string, runId: string, createdAt: string, count: number): StudioCheckpointState {
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt, state: { count }, superstep: 0, phase: "after_superstep",
    completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
  } };
}
const page: StudioHistoryPage = { order: "newest_first", before: null, items: [
  saved("cp-newer", "run-newer", "2026-01-01T00:30:00Z", 2), saved("cp-older", "run-older", "2026-01-01T00:10:00Z", 1)
] };
let host: ActionHost | undefined;
beforeEach(() => {
  const api = { threadHistory: vi.fn(async () => page) };
  connectionState.connection.call.mockImplementation((callback: (client: Pick<StudioClient, "threadHistory">) => Promise<StudioHistoryPage>) => callback(api));
});
afterEach(() => { host = undefined; vi.clearAllMocks(); });

describe("checkpoint, one noun in time travel", () => {
  it("History's Swap control names checkpoints once two are picked", async () => {
    host = new ActionHost(() => <ThreadHistoryDrawer close={() => undefined} entryId="entry" runId="run-newer" run={undefined} threadId="thread-one" focus={undefined} />);
    await host.settle();
    click(host, "thread-history-compare", 0); click(host, "thread-history-compare", 1);
    const swap = controls(host.tree, "history-compare-swap");
    expect(swap, "two picks offer Swap").toHaveLength(1);
    expect(renderToStaticMarkup(<>{swap}</>)).toContain(">Swap checkpoints<");
  });

  it("the refusal of a chat that is too large counts its checkpoints", () => {
    expect(CHAT_FILE_TOO_LARGE).toMatch(/\d+ checkpoints a turn, \d+ checkpoints and 2 MB/);
    expect(CHAT_FILE_TOO_LARGE).not.toMatch(/saved point/i);
  });

});
