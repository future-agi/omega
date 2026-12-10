// @vitest-environment jsdom
// Deterministic fixtures only: the run record opens on who started the run and when (a "Started" line at the top of
// its body, above the evaluations), from the run's own start entry (a run start, a chat send, edit or retry filed under
// it), not from the newest entry. Actors read in words: the local person is "You", a schedule "a schedule"; "local"
// and "cron" never show.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";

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
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => <section aria-label="Saved evaluations" data-testid="evaluations-mark" /> }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => null }));
vi.mock("./RunEventsPanel.js", () => ({ RunEventsPanel: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: (_api: unknown, filter: unknown) => f.list(filter), verifyReceipts: async () => ({ ok: true, length: 4 })
}));

const NOW = new Date(2026, 10, 28, 15, 0);
const at = (hour: number, minute: number) => new Date(2026, 10, 28, hour, minute).toISOString();
function row(seq: number, fields: Partial<Record<keyof StudioListedReceipt, unknown>>): StudioListedReceipt {
  return {
    id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: at(10, seq), actor: "local",
    action: "write", operationId: "addRunFeedback", summary: "Left feedback on the turn", runId: "run", threadId: "thread",
    interruptId: null, detail: {}, previousHash: null, hash: `sha256:${"a".repeat(64)}`, ...fields
  } as unknown as StudioListedReceipt;
}
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });
async function render(runId = "run") {
  await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="entry" runId={runId} threadId="thread" run={undefined} focus={undefined} />));
}
const started = () => host.querySelector<HTMLElement>('[data-testid="run-started"]');

describe("the run record's start line", () => {
  it("opens on who started the run and when, above the evaluations", async () => {
    f.list.mockResolvedValue({ receipts: [
      row(4, { actor: "cron" }),
      row(3, {}),
      row(2, { operationId: "sendChatMessage", summary: "Sent a message", at: at(11, 4) }),
      row(1, { action: "thread.create", operationId: "createThread", summary: "Started the conversation", runId: null })
    ], total: 4 });
    await render();
    const line = started();
    expect(line).not.toBeNull();
    const body = host.querySelector(".drawer-body")!;
    expect(body.firstElementChild).toBe(line);
    const evaluations = host.querySelector('[data-testid="evaluations-mark"]')!;
    expect(line!.compareDocumentPosition(evaluations) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line!.textContent).toContain("Started");
    expect(line!.textContent).toContain("You");
    expect(line!.textContent).toContain("Sent a message");
    expect(line!.textContent).toContain("11:04 AM");
    expect(line!.querySelector("time")?.getAttribute("datetime")).toBe(at(11, 4));
    expect(line!.textContent).not.toMatch(/\blocal\b|\bcron\b|receipt|T\d\d:\d\d/i);
    // Not one of the record's entries.
    expect(line!.matches('[data-testid="receipt"], .receipt-who')).toBe(false);
    expect(line!.querySelector('[data-testid="receipt"], .receipt-who')).toBeNull();
  });

  it("names a run start, a retry under its new run and a schedule in words", async () => {
    f.list.mockResolvedValue({ receipts: [
      row(2, { actor: "local", summary: "Cancelled the turn", action: "run.cancel", operationId: "cancelRun" }),
      row(1, { actor: "cron", action: "run.start", operationId: "createRun", summary: "Started a turn of summarizer" })
    ], total: 2 });
    await render();
    expect(started()!.textContent).toContain("a schedule");
    expect(started()!.textContent).toContain("Started a turn of summarizer");
    const who = [...host.querySelectorAll(".receipt-who")].map((item) => (item.textContent ?? "").split(" · ")[0]);
    expect(who).toEqual(["You", "a schedule"]);
    expect(host.textContent).not.toMatch(/\blocal\b|\bcron\b/);
  });

  it("starts a retried run on its retry, not on the run it repeats", async () => {
    f.list.mockResolvedValue({ receipts: [
      row(2, { operationId: "retryChatReply", summary: "Asked for the reply again", runId: "run-new", detail: { retriedRunId: "run" } }),
      row(1, { operationId: "sendChatMessage", summary: "Sent a message", runId: "run" })
    ], total: 2 });
    await render("run");
    expect(started()!.textContent).toContain("Sent a message");
    expect(started()!.textContent).not.toContain("Asked for the reply again");
  });

  it("shows no start line when the record holds no start of this run", async () => {
    f.list.mockResolvedValue({ receipts: [row(1, {})], total: 1 });
    await render();
    expect(started()).toBeNull();
  });
});
