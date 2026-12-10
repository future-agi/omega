// @vitest-environment jsdom
// Deterministic fixtures only: the run record drawer when the server refuses the chain check for a scoped caller.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioListedReceipt } from "@omega/studio-protocol/client";
import { AuditDrawer } from "./AuditDrawer.js";

const f = vi.hoisted(() => ({
  list: vi.fn(async (_filter: unknown): Promise<unknown> => ({ receipts: [], total: 0 })),
  verify: vi.fn(async (): Promise<unknown> => ({ ok: true, length: 0 })),
  // One connection for every render: the drawer's effect depends on it.
  session: {
    connection: { call: (read: (api: unknown) => unknown) => read({}), subscribeIdentity: () => () => undefined },
    epoch: 1, gate: { kind: "ready" }
  }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => f.session
}));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => null }));
vi.mock("../projects/ProjectScreens.js", () => ({ LazyRunProjectLink: () => null }));
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => null }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => null }));
vi.mock("./RunEventsPanel.js", () => ({ RunEventsPanel: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: (_api: unknown, filter: unknown) => f.list(filter), verifyReceipts: () => f.verify()
}));

function row(seq: number): StudioListedReceipt {
  return {
    id: `receipt_${seq}`, rowId: `row_${seq}`, seq, segment: 1, opens: null, at: "2026-01-01T00:00:00Z", actor: "alice",
    action: "thread.create", operationId: "createThread", summary: "Started a conversation", runId: null, threadId: "thread",
    interruptId: null, detail: {}, previousHash: null, hash: `sha256:${"a".repeat(64)}`
  } as unknown as StudioListedReceipt;
}
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  f.list.mockReset().mockResolvedValue({ receipts: [row(2), row(1)], total: 99 });
  f.verify.mockReset().mockRejectedValue(new StudioClientError(403, "forbidden", "Resource authorization unavailable."));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render() {
  await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="entry" runId="drawer-run"
    threadId="thread" run={undefined} focus={undefined} />));
}
const rows = () => [...host.querySelectorAll<HTMLElement>('[data-testid="receipt"]')];
const one = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("the run record when the chain check is refused", () => {
  it("lists the caller's own entries when the chain check is refused (403)", async () => {
    await render();
    expect(rows()).toHaveLength(2);
    expect(host.textContent).not.toContain("Something went wrong");
  });

  it("says the chain was not checked in one calm line, with no chain status, no count and no row marked", async () => {
    await render();
    const line = one("chain-skipped");
    expect(line).not.toBeNull();
    expect(line!.textContent).toMatch(/your entries only/);
    expect(one("chain-status")).toBeNull();
    expect(one("receipt-unchecked")).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(rows().length).toBeGreaterThan(0);
    for (const item of rows()) {
      expect(item.getAttribute("data-broken")).toBe("false");
      expect(item.getAttribute("data-check")).not.toBe("checked");
    }
    expect(host.textContent).not.toContain("99");
  });

  it("keeps the whole-conversation toggle listing after a refused check", async () => {
    await render();
    await act(async () => { one("audit-thread")!.click(); });
    expect(f.list).toHaveBeenLastCalledWith({ threadId: "thread" });
    expect(rows()).toHaveLength(2);
    expect(one("chain-skipped")).not.toBeNull();
  });

  it("GUARD: a verify failure other than 403 still shows the problem", async () => {
    f.verify.mockReset().mockRejectedValue(new StudioClientError(500, "internal", "boom"));
    await render();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Something went wrong: boom");
  });

  it("GUARD: a refused check shows only what the scoped list returned, for the same run filter as the verified drawer", async () => {
    await render();
    expect(f.list).toHaveBeenCalledTimes(1);
    expect(f.list).toHaveBeenLastCalledWith({ runId: "drawer-run" });
    expect(rows().map((item) => item.getAttribute("data-receipt-id"))).toEqual(["receipt_2", "receipt_1"]);
    f.list.mockClear();
    f.verify.mockReset().mockResolvedValue({ ok: true, length: 2 });
    await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="entry" runId="other-run"
      threadId="thread" run={undefined} focus={undefined} />));
    expect(f.list).toHaveBeenLastCalledWith({ runId: "other-run" });
  });

  it("GUARD: when the scoped list is refused too, nothing is listed and the problem shows", async () => {
    f.list.mockReset().mockRejectedValue(new StudioClientError(403, "forbidden", "Resource authorization unavailable."));
    await render();
    expect(rows()).toHaveLength(0);
    expect(one("chain-skipped")).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Something went wrong");
  });
});
