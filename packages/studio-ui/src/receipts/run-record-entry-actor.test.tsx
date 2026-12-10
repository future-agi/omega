// @vitest-environment jsdom
// Deterministic fixtures only: under omega dev every entry is filed under the local actor. For a run an API client or a
// schedule started (its stamp), that run's own entries name the stamp's caller, not "You".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt, StudioRunStarter } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";
import type { RunModel } from "../run/run-model.js";

const f = vi.hoisted(() => ({
  list: vi.fn(async (_filter: unknown): Promise<unknown> => ({ receipts: [], total: 0 })),
  session: {
    connection: { call: (read: (api: unknown) => unknown) => read({}), subscribeIdentity: () => () => undefined },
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
  listReceipts: (_api: unknown, filter: unknown) => f.list(filter), verifyReceipts: async () => ({ ok: true, length: 2 })
}));

const AT = new Date(2026, 10, 28, 10, 56).toISOString();
const row = (seq: number, fields: Record<string, unknown>) => ({
  id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: AT, actor: "local", action: "run.start",
  operationId: "createThreadRun", summary: "Started a turn of summarizer", runId: "run", threadId: "thread",
  interruptId: null, detail: {}, previousHash: null, hash: `sha256:${"a".repeat(64)}`, ...fields
}) as unknown as StudioListedReceipt;
const model = (startedBy: StudioRunStarter): RunModel =>
  ({ runId: "run", status: "succeeded", nodes: {}, executions: [], checkpoints: [], replayed: false, view: { id: "run", startedBy } } as unknown as RunModel);

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const who = () => [...host.querySelectorAll<HTMLElement>(".receipt-who")].map((node) => node.textContent ?? "");

describe("the run record's entries name the stamped caller", () => {
  it("an API client's run start entry reads API client, not You", async () => {
    f.list.mockResolvedValue({ receipts: [row(1, {})], total: 1 });
    await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="e" runId="run" threadId="thread" run={model({ kind: "api", userId: "api-client-7" })} focus={undefined} />));
    expect(who()).toHaveLength(1);
    expect(who()[0]).toMatch(/^API client · /u);
    expect(who()[0]).not.toMatch(/\bYou\b|\blocal\b/u);
  });
  it("a schedule's entry reads the schedule, and another run's local entry stays You", async () => {
    f.list.mockResolvedValue({ receipts: [row(2, { runId: "other", summary: "Left feedback", action: "write" }), row(1, {})], total: 2 });
    await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="e" runId="run" threadId="thread"
      run={model({ kind: "schedule", schedule: { id: "c", entry: "summarizer", cron: "0 6 * * *", timezone: "UTC", deleted: true } })} focus={undefined} />));
    expect(who()[1]).toMatch(/^Schedule 0 6 \* \* \* \(deleted\) · /u);
    expect(who()[0]).toMatch(/^You · /u);
  });
});
