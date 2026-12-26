// @vitest-environment jsdom
// Deterministic run reads only; no server, integration or provider is contacted.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioRunEventView, StudioRunPolicyView, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { RunEventsPanel } from "./RunEventsPanel.js";
import { AuditDrawer } from "./AuditDrawer.js";

const f = vi.hoisted(() => {
  const getRun = vi.fn((_id: string): Promise<StudioRunView> => Promise.reject(new Error("No fixture")));
  const makeConnection = () => {
    const api = { getRun };
    return { api, subscribeIdentity: () => () => undefined,
      call: <T,>(read: (api: Pick<StudioClient, "getRun">) => T): T => read(api) };
  };
  return { getRun, makeConnection, connection: makeConnection(), epoch: 1, ready: true, realProvider: false,
    receipts: vi.fn(async () => ({ receipts: [] })) };
});
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  return { ...actual, useConnection: () => f.realProvider ? actual.useConnection() : ({
    connection: f.connection, epoch: f.epoch, gate: { kind: f.ready ? "ready" : "offline" }
  }) };
});
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => null }));
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => <section aria-label="Saved evaluations" /> }));
vi.mock("../evaluators/RunFeedback.js", () => ({ RunFeedback: () => <section aria-label="Feedback" /> }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: () => f.receipts(), verifyReceipts: async () => ({ ok: true, length: 0 })
}));
const basePolicy: StudioRunPolicyView = { multitaskStrategy: null, onDisconnect: "continue", afterSeconds: null,
  durability: "sync", startAfter: null, rerunOf: null };
function notice(state: StudioRunEventView["state"], attempt = 1): StudioRunEventView {
  return { noticeId: `notice-${attempt}`, attempt, event: "run.completed", state, code: null, webhookStatus: null };
}
function view(policy?: StudioRunPolicyView, id = "drawer-run"): StudioRunView {
  return { id, workflowId: "flow", traceId: "trace", status: "succeeded", createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:01Z", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:01Z",
    output: null, supersteps: 0, steps: [], checkpoints: [], threadId: "thread", entryId: "entry",
    ...(policy === undefined ? {} : { policy }) };
}
function deferred() {
  let resolve!: (value: StudioRunView) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<StudioRunView>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  f.getRun.mockReset().mockResolvedValue(view()); f.receipts.mockReset().mockResolvedValue({ receipts: [] });
  f.connection = f.makeConnection(); f.epoch = 1; f.ready = true; f.realProvider = false;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render(runId = "drawer-run") {
  await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="entry" runId={runId}
    threadId="thread" run={undefined} focus={undefined} />));
}
function panel(): HTMLElement {
  const element = host.querySelector<HTMLElement>('section[aria-label="Run notifications"]');
  expect(element, "Run notifications remain separate from receipts").not.toBeNull();
  return element!;
}

const info = { protocol: "studio-protocol/1.0", supported: ["1.0"], capabilities: [],
  project: { name: "notification-fixture", source: "manifest", entries: 1, loadErrors: 0 } };
async function realConnection() {
  f.realProvider = true;
  const readInfo = vi.fn(async (): Promise<Response> => Response.json(info));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    if (path === "/studio/v1/info") return readInfo();
    if (path === "/studio/v1/runs/drawer-run") return Response.json(await f.getRun("drawer-run"));
    throw new Error("Unexpected fixture request");
  }));
  const connection = new StudioConnection("https://studio.invalid", undefined);
  await connection.probe();
  await act(async () => root.render(<ConnectionProvider connection={connection}>
    <RunEventsPanel runId="drawer-run" />
  </ConnectionProvider>));
  return { connection, readInfo };
}

describe("Run notifications", () => {
  it("shows the run's feedback in the run record, after its saved evaluations", async () => {
    await render();
    const labels = [...host.querySelectorAll("section[aria-label]")].map((section) => section.getAttribute("aria-label"));
    expect(labels.indexOf("Feedback")).toBeGreaterThan(labels.indexOf("Saved evaluations"));
    expect(labels.indexOf("Saved evaluations")).toBeGreaterThanOrEqual(0);
  });
  it("does not attribute a locally refused callback destination to the endpoint", async () => {
    f.getRun.mockResolvedValue(view({ ...basePolicy, runEvents: [
      { ...notice("rejected"), code: "callback_destination_refused" }
    ] }));
    await render();
    expect(panel().textContent).toContain("Rejected");
    expect(panel().textContent).toContain("callback_destination_refused");
    expect(panel().textContent).not.toContain("refused by the endpoint");
  });
  it("does not describe a capacity-expired notification as too old", async () => {
    f.getRun.mockResolvedValue(view({ ...basePolicy, runEvents: [{ ...notice("expired"), code: "queue_cap" }] }));
    await render();
    expect(panel().textContent).toContain("Expired");
    expect(panel().textContent).toContain("queue_cap");
    expect(panel().textContent).not.toContain("too old to send");
  });
  it("hides loaded evidence as soon as another credential is accepted while the gate stays ready", async () => {
    f.getRun.mockResolvedValueOnce(view({ ...basePolicy, runEventsHeld: "Previous credential evidence" }));
    const { connection, readInfo } = await realConnection();
    const epoch = connection.epoch, api = connection.api, current = deferred();
    expect(panel().textContent).toContain("Previous credential evidence");
    f.getRun.mockReturnValueOnce(current.promise);
    let accept!: (value: Response) => void;
    readInfo.mockReturnValueOnce(new Promise<Response>((resolve) => { accept = resolve; }));
    let probing!: ReturnType<StudioConnection["useKey"]>;
    await act(async () => { probing = connection.useKey("synthetic-replacement"); });
    expect(connection.api).not.toBe(api);
    expect(connection.gate.kind).toBe("ready"); expect(connection.epoch).toBe(epoch);
    // Until the server has said whose it is, the page is still that of the one before, who asks for nothing more meanwhile.
    expect(panel().textContent).toContain("Previous credential evidence");
    expect(f.getRun).toHaveBeenCalledTimes(1);
    await act(async () => { accept(Response.json(info)); await probing; });
    expect(panel().textContent).not.toContain("Previous credential evidence");
    expect(panel().textContent).toContain("Loading");
    expect(f.getRun).toHaveBeenCalledTimes(2);
    expect(connection.gate.kind).toBe("ready"); expect(connection.epoch).toBe(epoch);
    await act(async () => current.resolve(view({ ...basePolicy, runEventsHeld: "Replacement credential evidence" })));
    expect(panel().textContent).toContain("Replacement credential evidence");
    expect(panel().textContent).not.toContain("Previous credential evidence");
  });
  it.each(["result", "failure"] as const)("fences an old pending %s during ready-to-ready credential replacement", async (completion) => {
    const old = deferred(), current = deferred();
    f.getRun.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const { connection } = await realConnection();
    const epoch = connection.epoch, api = connection.api;
    await act(async () => {
      // Settle the old read in the same turn as replacement, before effect cleanup can run.
      if (completion === "result") old.resolve(view({ ...basePolicy, runEventsHeld: "Stale credential evidence" }));
      else old.reject(new Error("Old credential failure"));
      await connection.useKey("synthetic-replacement");
    });
    expect(connection.api).not.toBe(api);
    expect(connection.gate.kind).toBe("ready"); expect(connection.epoch).toBe(epoch);
    expect(panel().textContent).not.toContain("Stale credential evidence");
    expect(panel().textContent).not.toContain("Could not load run notifications");
    expect(panel().textContent).toContain("Loading");
    expect(f.getRun).toHaveBeenCalledTimes(2);
    await act(async () => current.resolve(view({ ...basePolicy, runEventsHeld: "Current credential evidence" })));
    expect(panel().textContent).toContain("Current credential evidence");
  });
  it("shows held explanations separately from each attempt's pending, rejected and expired state", async () => {
    f.getRun.mockResolvedValue(view({ ...basePolicy, runEventsHeld: "No usable run-events credential", runEvents: [
      notice("pending"), { ...notice("rejected", 2), event: "run.failed", code: "http_403" },
      { ...notice("expired", 3), event: "run.waiting", code: "too_old" }
    ] }));
    await render();
    const text = panel().textContent;
    for (const word of ["Held", "No usable run-events credential", "Pending", "Rejected", "Expired", "Attempt 1",
      "Attempt 2", "Attempt 3", "run.completed", "run.failed", "run.waiting", "http_403", "too_old", "Last read"])
      expect(text).toContain(word);
    expect(panel().querySelector("time")?.getAttribute("datetime")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(f.getRun).toHaveBeenCalledExactlyOnceWith("drawer-run");
  });
  it("labels sent as endpoint acceptance and unmatched as routing evidence, never delivery", async () => {
    f.getRun.mockResolvedValue(view({ ...basePolicy, runEvents: [{ ...notice("sent"), webhookStatus: "unmatched" }] }));
    await render();
    expect(panel().textContent).toContain("Sent");
    expect(panel().textContent).toContain("accepted by the run-events endpoint");
    expect(panel().textContent).toContain("Webhook routing: unmatched");
    expect(panel().textContent).toContain("not downstream delivery");
    expect(panel().textContent).not.toMatch(/delivered/i);
    expect(panel().querySelector("button, input, textarea, select")).toBeNull();
  });
  it.each([undefined, basePolicy, { ...basePolicy, runEvents: [] }])("does not turn absent or empty evidence into success (%#)", async (policy) => {
    f.getRun.mockResolvedValue(view(policy)); await render();
    expect(panel().textContent).toContain("No notification evidence available for this run.");
    expect(panel().textContent).not.toMatch(/\bSent\b|\bDelivered\b|\bSuccess\b/i);
  });
  it("shows held evidence even without an attempt", async () => {
    f.getRun.mockResolvedValue(view({ ...basePolicy, runEventsHeld: "Waiting for a credential" })); await render();
    expect(panel().textContent).toContain("Held"); expect(panel().textContent).toContain("Waiting for a credential");
  });
  it("reads the drawer run again after closing and reopening", async () => {
    f.getRun.mockResolvedValueOnce(view({ ...basePolicy, runEvents: [notice("pending")] }));
    await render(); expect(panel().textContent).toContain("Pending");
    await act(async () => root.render(null));
    f.getRun.mockResolvedValue(view({ ...basePolicy, runEvents: [notice("expired")] }));
    await render(); expect(panel().textContent).toContain("Expired"); expect(f.getRun).toHaveBeenCalledTimes(2);
  });
  it.each(["run", "connection", "epoch"] as const)("fences an old response when the %s changes", async (target) => {
    const old = deferred(), current = deferred();
    f.getRun.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    await render(); expect(panel().textContent).toContain("Loading");
    if (target === "connection") f.connection = f.makeConnection();
    if (target === "epoch") f.epoch++;
    await render(target === "run" ? "next-run" : "drawer-run");
    await act(async () => current.resolve(view({ ...basePolicy, runEventsHeld: "Current evidence" })));
    expect(panel().textContent).toContain("Current evidence");
    await act(async () => old.resolve(view({ ...basePolicy, runEventsHeld: "Stale evidence" })));
    expect(panel().textContent).toContain("Current evidence"); expect(panel().textContent).not.toContain("Stale evidence");
    expect(f.getRun).toHaveBeenLastCalledWith(target === "run" ? "next-run" : "drawer-run");
  });
  it("hides loaded evidence immediately while a different connection is being read", async () => {
    f.getRun.mockResolvedValueOnce(view({ ...basePolicy, runEventsHeld: "Previous connection" })); await render();
    expect(panel().textContent).toContain("Previous connection");
    f.connection = f.makeConnection(); f.getRun.mockReturnValue(deferred().promise); await render();
    expect(panel().textContent).not.toContain("Previous connection"); expect(panel().textContent).toContain("Loading");
  });
  it("ignores an old failure after switching runs", async () => {
    const old = deferred(); f.getRun.mockReturnValueOnce(old.promise); await render();
    f.getRun.mockResolvedValue(view({ ...basePolicy, runEventsHeld: "New run" })); await render("new-run");
    await act(async () => old.reject(new Error("Old failure")));
    expect(panel().textContent).toContain("New run"); expect(panel().textContent).not.toContain("Old failure");
  });
  it("keeps notification evidence when receipts fail and Whole conversation is selected", async () => {
    f.receipts.mockRejectedValue(new Error("Receipt read failed"));
    f.getRun.mockResolvedValue(view({ ...basePolicy, runEventsHeld: "Notification still waiting" })); await render();
    await act(async () => host.querySelector<HTMLInputElement>('[data-testid="audit-thread"]')!.click());
    expect(host.textContent).toContain("Receipt read failed");
    expect(host.querySelector<HTMLInputElement>('[data-testid="audit-thread"]')!.checked).toBe(true);
    expect(panel().textContent).toContain("Notification still waiting");
    expect(f.getRun).toHaveBeenCalledExactlyOnceWith("drawer-run");
  });
  it("distinguishes a failed notification read from absent evidence", async () => {
    f.getRun.mockRejectedValue(new Error("Run read failed")); await render();
    expect(panel().querySelector('[role="alert"]')?.textContent).toContain("Could not load run notifications");
    expect(panel().textContent).not.toContain("No notification evidence");
  });
  it("ignores inherited policy and notification fields", async () => {
    f.getRun.mockResolvedValue(Object.assign(Object.create({ policy: { ...basePolicy, runEventsHeld: "Inherited policy" } }) as StudioRunView, view()));
    await render(); expect(panel().textContent).not.toContain("Inherited policy");
    expect(panel().textContent).toContain("No notification evidence");
    await act(async () => root.render(null));
    const policy: StudioRunPolicyView = Object.assign(Object.create({ runEventsHeld: "Inherited held", runEvents: [notice("sent")] }) as StudioRunPolicyView, basePolicy);
    f.getRun.mockResolvedValue(view(policy)); await render();
    expect(panel().textContent).not.toContain("Inherited held"); expect(panel().textContent).not.toContain("Sent");
  });
  it("does not expose extra callback or context fields in run evidence", async () => {
    const policy = { ...basePolicy, runEvents: [{ ...notice("pending"), context: "hidden context" }],
      callbackUrl: "https://example.invalid/private-callback", webhookContext: { message: "hidden context" } };
    f.getRun.mockResolvedValue(view(policy)); await render();
    expect(panel().textContent).toContain("Pending"); expect(panel().textContent).not.toContain("hidden context");
    expect(panel().textContent).not.toContain("private-callback");
  });
});
