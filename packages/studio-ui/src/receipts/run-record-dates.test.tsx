// @vitest-environment jsdom
// Deterministic fixtures only: every date in the run record is in house style, in a <time> whose dateTime is the ISO
// value and whose title is the full timestamp: "11:04 AM" today, "Nov 20, 10:00 AM" earlier this year, with the year
// before that. No raw ISO timestamp is shown: not on an entry, not on "Last read", not on a saved evaluation.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";
import { RunEventsPanel } from "./RunEventsPanel.js";
import { RunEvaluations } from "../evaluators/RunEvaluations.js";

const f = vi.hoisted(() => ({
  list: vi.fn(async (_filter: unknown): Promise<unknown> => ({ receipts: [], total: 0 })),
  api: {
    getRun: vi.fn(async (): Promise<unknown> => ({ id: "run", policy: undefined })),
    runs: { listEvaluations: vi.fn(async (): Promise<unknown> => ({ evaluations: [] })) }
  },
  session: undefined as unknown
}));
f.session = {
  connection: { api: f.api, call: (read: (api: unknown) => unknown) => read(f.api), subscribeIdentity: () => () => undefined },
  epoch: 1, gate: { kind: "ready", info: { caller: null } }
};
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => f.session }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => null }));
vi.mock("../projects/ProjectScreens.js", () => ({ LazyRunProjectLink: () => null }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: (_api: unknown, filter: unknown) => f.list(filter), verifyReceipts: async () => ({ ok: true, length: 2 })
}));

const NOW = new Date(2026, 10, 28, 15, 0);
const ISO_SHOWN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const today = new Date(2026, 10, 28, 11, 4).toISOString();
const earlier = new Date(2026, 10, 20, 10, 0).toISOString();
const lastYear = new Date(2025, 10, 20, 10, 0).toISOString();
function row(seq: number, when: string): StudioListedReceipt {
  return {
    id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: when, actor: "local",
    action: "write", operationId: "addRunFeedback", summary: "Left feedback on the turn", runId: "run", threadId: "thread",
    interruptId: null, detail: {}, previousHash: null, hash: `sha256:${"a".repeat(64)}`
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

describe("dates in the run record", () => {
  it("shows each entry's time in house style in a <time>", async () => {
    f.list.mockResolvedValue({ receipts: [row(3, today), row(2, earlier), row(1, lastYear)], total: 3 });
    await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="entry" runId="run" threadId="thread" run={undefined} focus={undefined} />));
    const times = [...host.querySelectorAll(".receipt-who time")];
    expect(times.map((item) => item.textContent)).toEqual(["11:04 AM", "Nov 20, 10:00 AM", "Nov 20, 2025, 10:00 AM"]);
    expect(times.map((item) => item.getAttribute("datetime"))).toEqual([today, earlier, lastYear]);
    for (const item of times) expect(item.getAttribute("title")).toMatch(/\S/);
    const who = [...host.querySelectorAll(".receipt-who")].map((item) => item.textContent ?? "");
    expect(who[1]).toBe("You · Nov 20, 10:00 AM");
    expect(host.querySelector(".drawer-body")!.textContent).not.toMatch(ISO_SHOWN);
  });

  it("says when the notifications were last read in house style, keeping the ISO dateTime", async () => {
    await act(async () => root.render(<RunEventsPanel runId="run" />));
    const panel = host.querySelector('[aria-label="Run notifications"]')!;
    expect(panel.textContent).toContain("Last read");
    const time = panel.querySelector("time")!;
    expect(time.textContent).toBe("3:00 PM");
    expect(time.getAttribute("datetime")).toBe(NOW.toISOString());
    expect(time.getAttribute("title")).toMatch(/\S/);
    expect(panel.textContent).not.toMatch(ISO_SHOWN);
  });

  it("dates a saved evaluation in house style, keeping the ISO dateTime", async () => {
    f.api.runs.listEvaluations.mockResolvedValue({ evaluations: [{ id: "evaluation_1", passed: true, score: 1, createdAt: earlier, evaluators: [], judges: [] }] });
    await act(async () => root.render(<RunEvaluations runId="run" />));
    const time = host.querySelector('[data-testid="run-evaluation"] time')!;
    expect(time.textContent).toBe("Nov 20, 10:00 AM");
    expect(time.getAttribute("datetime")).toBe(earlier);
    expect(host.textContent).not.toMatch(ISO_SHOWN);
  });
});
