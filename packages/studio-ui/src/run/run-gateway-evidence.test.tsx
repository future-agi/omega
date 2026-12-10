import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunBar, type RunBarProps } from "./RunBar.js";
import { AuditDrawer } from "../receipts/AuditDrawer.js";
import type { RunModel } from "./run-model.js";
const f = vi.hoisted(() => ({ runs: [] as Array<string | undefined>, receiptFailed: false, wholeThread: false }));
vi.mock("../evaluators/ScoreRun.js", () => ({ ScoreRun: () => null }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { api: { streamRun: vi.fn() } } }) }));
vi.mock("../gateway-evidence/useGatewayEvidence.js", () => ({ useGatewayEvidence: (runId: string | undefined) => {
  f.runs.push(runId);
  return { failed: false, rows: runId === undefined || runId === "legacy" ? [] : [{ runId, nodeId: "draft", sequence: 1,
    request: { requestKey: "request", callId: "call", executionId: "execution", runtimeRunId: "runtime", model: "demo", turn: 0,
      phase: "final", evidence: { dispatched: "unknown", gatewayRequestId: null, clientRequestId: `${runId}-echo` } }
  }] };
} }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: (initial: unknown) => react.useState(
    f.receiptFailed && typeof initial === "object" && initial !== null && "state" in initial && initial.state === "loading"
      ? { state: "failed", message: "receipt read failed" } : f.wholeThread && initial === false ? true : initial
  ) };
});
const drawerProps = { close() {}, entryId: "entry", runId: undefined, run: undefined, threadId: undefined, focus: undefined };
const props: RunBarProps = { title: "Demo", run: { runId: "old-run", status: "cancelled" } as RunModel,
  inputOpen: false, busy: false, reconnecting: false, problem: "read failed",
  onOpenInput() {}, onCancel() {}, onContinue() {}, onNewRun() {} };
beforeEach(() => { f.runs.length = 0; f.receiptFailed = false; f.wholeThread = false; });

describe("run-bound gateway panels", () => {
  it("keeps Run notifications beside saved evaluations despite failed receipts and whole-conversation scope", () => {
    f.receiptFailed = true; f.wholeThread = true;
    const html = renderToStaticMarkup(<AuditDrawer {...drawerProps} runId="drawer-run" threadId="thread" />);
    expect(html).toContain('aria-label="Run notifications"');
    expect(html).toContain('aria-label="Saved evaluations"');
    expect(html).toContain("receipt read failed"); expect(html).toContain("Whole conversation");
    expect(html).not.toContain("delivered");
    expect(renderToStaticMarkup(<AuditDrawer {...drawerProps} threadId="thread" />)).not.toContain('aria-label="Run notifications"');
  });
  it("shows evidence beside a generic problem only when a run is available", () => {
    const html = renderToStaticMarkup(<RunBar {...props} />);
    expect(html).toContain("Your request id old-run-echo"); expect(f.runs).toEqual(["old-run"]);
    f.runs.length = 0;
    const empty = renderToStaticMarkup(<RunBar {...props} run={undefined} />);
    expect(empty).not.toContain("Gateway evidence"); expect(f.runs).toEqual([]);
    expect(renderToStaticMarkup(<RunBar {...props} problem={undefined} />)).not.toContain("Gateway evidence");
    // A new-run input/action must not attribute its failure to the previously shown run.
    expect(renderToStaticMarkup(<RunBar {...props} inputOpen />)).not.toContain("Gateway evidence");
  });
  it("keeps the drawer evidence separate from failed receipts and whole-conversation scope", () => {
    f.receiptFailed = true; f.wholeThread = true;
    const html = renderToStaticMarkup(<AuditDrawer {...drawerProps} runId="drawer-run" threadId="thread" />);
    expect(html).toContain("receipt read failed"); expect(html).toContain("Your request id drawer-run-echo");
    expect(html).toContain("Requests recorded for this run"); expect(html).not.toContain("Chain verified");
    expect(f.runs).toEqual(["drawer-run"]);
    expect(renderToStaticMarkup(<AuditDrawer {...drawerProps} threadId="thread" />)).not.toContain("Gateway evidence");
  });
  it("old runs render unavailable, and changing selection never displays the old echo", () => {
    const legacy = renderToStaticMarkup(<AuditDrawer {...drawerProps} runId="legacy" />);
    expect(legacy).toContain("Gateway evidence is unavailable for this run.");
    const next = renderToStaticMarkup(<AuditDrawer {...drawerProps} runId="next-run" />);
    expect(next).toContain("next-run-echo"); expect(next).not.toContain("old-run-echo");
  });
});
