// @vitest-environment jsdom
// Deterministic fixtures only. The run record's title names the run it is for (its input and its local start time,
// with the full time on hover), and its feedback form puts "Comment (optional)" above its field, at the field's edge.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunModel } from "../run/run-model.js";
import { AuditDrawer } from "./AuditDrawer.js";
import { RunFeedback } from "../evaluators/RunFeedback.js";

const f = vi.hoisted(() => {
  const api = {
    getRun: vi.fn(async (_runId: string): Promise<unknown> => { throw new Error("not read"); }),
    listRunFeedback: vi.fn(async () => ({ feedback: [] }))
  };
  return {
    api,
    session: {
      connection: { call: (read: (client: typeof api) => unknown) => read(api), subscribeIdentity: () => () => undefined },
      epoch: 1, gate: { kind: "ready" }
    }
  };
});
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => f.session }));
vi.mock("../gateway-evidence/GatewayEvidence.js", () => ({ GatewayEvidencePanel: () => null }));
vi.mock("../evaluators/RunEvaluations.js", () => ({ RunEvaluations: () => null }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("./RunEventsPanel.js", () => ({ RunEventsPanel: () => null }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listReceipts: async () => ({ receipts: [], total: 0 }), verifyReceipts: async () => ({ ok: true, length: 0 })
}));

const started = new Date();
started.setHours(11, 4, 0, 0);
const at = started.toISOString();
const view = (runId: string, message: string) => ({
  id: runId, status: "succeeded", startedAt: at, createdAt: at, updatedAt: at, endedAt: at, threadId: "thread", entryId: "entry",
  steps: [{ nodeId: "start", kind: "input", status: "succeeded", input: { message } }], checkpoints: []
});
const clock = started.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  f.api.getRun.mockReset().mockRejectedValue(new Error("not read"));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.head.replaceChildren(); vi.unstubAllGlobals(); });

async function record(run?: RunModel) {
  await act(async () => root.render(<AuditDrawer close={() => undefined} entryId="entry" runId="run-7" threadId="thread" run={run} focus={undefined} />));
  await act(async () => { await Promise.resolve(); });
}
const title = () => host.querySelector("h2");

describe("the run record's title", () => {
  it("names the run from its input and its local start time, read for the run it is about", async () => {
    f.api.getRun.mockResolvedValue(view("run-7", "order status beta one"));
    await record();
    expect(f.api.getRun).toHaveBeenCalledWith("run-7");
    expect(title()?.textContent).toBe(`Run record · order status beta one · ${clock}`);
    const time = title()?.querySelector("time");
    expect(time?.getAttribute("datetime")).toBe(at);
    expect(time?.getAttribute("title")).toBe(started.toLocaleString());
    expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Run record");
  });

  it("uses the shown run's view when the record is about that run, without reading it again", async () => {
    await record({ runId: "run-7", status: "succeeded", nodes: {}, checkpoints: [], replayed: true, view: view("run-7", "refund request gamma one") } as unknown as RunModel);
    expect(f.api.getRun).not.toHaveBeenCalled();
    expect(title()?.textContent).toBe(`Run record · refund request gamma one · ${clock}`);
  });

  it("shortens a long input to one line", async () => {
    f.api.getRun.mockResolvedValue(view("run-7", `${"a long question about an order ".repeat(4)}\nsecond line`));
    await record();
    const named = title()?.textContent ?? "";
    expect(named).toMatch(/^Run record · a long question about an order a lon[^·\n]*… · /);
    expect(named.split(" · ")[1]!.length).toBeLessThanOrEqual(41);
  });

  it("stays Run record when the run cannot be read", async () => {
    await record();
    expect(title()?.textContent).toBe("Run record");
  });
});

describe("the run record's comment field", () => {
  it("puts its label above the field, starting at the field's edge", async () => {
    const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "receipts.css"), "utf8");
    document.head.append(Object.assign(document.createElement("style"), { textContent: css }));
    await act(async () => root.render(<RunFeedback runId="run-7" />));
    const field = host.querySelector('[data-testid="run-feedback-comment"]')!;
    const label = field.closest("label")!;
    expect(label.textContent).toBe("Comment (optional)");
    const style = getComputedStyle(label);
    expect(style.display).toBe("flex");
    expect(style.flexDirection).toBe("column");
    expect(style.alignItems).toBe("stretch");
  });
});
