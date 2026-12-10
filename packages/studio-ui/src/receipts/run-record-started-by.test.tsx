// @vitest-environment jsdom
// Deterministic fixtures only: the run record's Started line names who STARTED the run from the run's own stamp
// (StudioRunView.startedBy) when it has one: an API client or a schedule is never "You", even though omega dev files
// every entry under the local actor. A run with no stamp keeps the start entry's actor.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt, StudioRunStarter } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";
import type { RunModel } from "../run/run-model.js";

const f = vi.hoisted(() => ({
  list: vi.fn(async (_filter: unknown): Promise<unknown> => ({ receipts: [], total: 0 })),
  getRun: vi.fn(async (_runId: string): Promise<unknown> => { throw new Error("not read"); }),
  session: {
    connection: { call: (read: (api: unknown) => unknown) => read({ getRun: (id: string) => f.getRun(id) }), subscribeIdentity: () => () => undefined },
    epoch: 1, gate: { kind: "ready", info: { caller: null } }
  }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => f.session }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => null }));
vi.mock("../projects/ProjectScreens.js", () => ({ LazyRunProjectLink: () => null }));
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => null }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => null }));
vi.mock("./RunEventsPanel.js", () => ({ RunEventsPanel: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: (_api: unknown, filter: unknown) => f.list(filter), verifyReceipts: async () => ({ ok: true, length: 1 })
}));

const NOW = new Date(2026, 10, 28, 15, 0);
const AT = new Date(2026, 10, 28, 10, 56).toISOString();
const START = {
  id: "receipt_1", rowId: "row_1", seq: 1, segment: 1, opens: null, at: AT, actor: "local", action: "run.start",
  operationId: "createThreadRun", summary: "Started a turn of summarizer", runId: "run", threadId: "thread",
  interruptId: null, detail: {}, previousHash: null, hash: `sha256:${"a".repeat(64)}`
} as unknown as StudioListedReceipt;
const model = (startedBy: StudioRunStarter | undefined): RunModel =>
  ({ runId: "run", status: "succeeded", nodes: {}, executions: [], checkpoints: [], replayed: false,
    view: { id: "run", ...(startedBy === undefined ? {} : { startedBy }) } } as unknown as RunModel);

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  f.list.mockResolvedValue({ receipts: [START], total: 1 });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); f.getRun.mockReset(); });
async function render(run: RunModel | undefined) {
  await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="entry" runId="run" threadId="thread" run={run} focus={undefined} />));
}
const line = () => host.querySelector<HTMLElement>('[data-testid="run-started"]')?.textContent ?? "";

describe("the run record's Started line names who started the run", () => {
  it("an API client with its userId, not You", async () => {
    await render(model({ kind: "api", userId: "api-client-7" }));
    expect(line()).toContain("Started by API client");
    expect(line()).toContain("10:56 AM");
    expect(line()).not.toMatch(/\bYou\b|\blocal\b/u);
  });

  it("a deleted schedule by its cron expression, marked deleted", async () => {
    await render(model({ kind: "schedule", schedule: { id: "cron_1", entry: "summarizer", cron: "0 6 * * *", timezone: "UTC", deleted: true } }));
    expect(line()).toContain("Started by schedule 0 6 * * * (deleted)");
    expect(line()).not.toMatch(/\bYou\b|\blocal\b/u);
  });

  it("reads the run's stamp when the page holds another run", async () => {
    f.getRun.mockResolvedValue({ id: "run", startedBy: { kind: "schedule", schedule: { id: "c", entry: "summarizer", cron: "*/5 * * * *", timezone: "UTC", runNow: true } } });
    await render(undefined);
    expect(f.getRun).toHaveBeenCalledWith("run");
    expect(line()).toContain("Started by schedule */5 * * * * · Run now");
  });

  it("keeps the start entry's actor for a run with no stamp", async () => {
    await render(model(undefined));
    expect(line()).toContain("You");
    expect(line()).toContain("Started a turn of summarizer");
  });
});
