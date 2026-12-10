// The governed agent's run options reach runAgent (session id, trace sink, turn limit), and a
// caller's approveTool is asked only after the gate's own handler approves: an approve-everything
// handler cannot let the off-list open through, and the trace still names the gate as reviewer.
// Raising approvalRiskThreshold above the tools' risk skips the approval handler, and the same
// policy still refuses the off-list open as the pre-action authorizer. A syscall table checks the
// browser.control permission after the host gate, and toolConcurrency never runs browser calls at once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaBrowserTools } from "@omega/browser-tools-provider";
import { withReplay } from "@omega/core/testing";
import { startFixtureSite } from "./fixture-site.ts";
import { main as runApprovalThreshold } from "./run-approval-threshold.ts";
import { main as runConcurrency } from "./run-concurrency.ts";
import { main as runOptions } from "./run-options.ts";
import { main as runSyscall } from "./run-syscall.ts";
import { EXAMPLES, recordedRun, recordedSnapshots } from "./run.ts";

test("run() passes runAgent's options through and asks a caller's approveTool only after its own", async (t) => {
  t.mock.method(console, "log", () => {});
  const site = await startFixtureSite();
  try {
    const { result, requests } = await withReplay({ exchanges: recordedRun(site.url) }, () =>
      runOptions(site.url)
    );
    assert.deepEqual(result.lines, [
      "session: support-42",
      "browser_open: ran",
      "browser_open: refused (navigation blocked: 'tracking.example.net' is not on the allow-list [127.0.0.1])",
      "approvals decided by: navigation-provenance-policy, navigation-provenance-policy",
      "model requests: 3; the last offers toolChoice none"
    ]);
    assert.equal(requests.length, 3);
    assert.equal((requests[2]!.body as { tool_choice?: unknown }).tool_choice, "none",
      "after maxTurns 2 turns that called tools, the runtime asks for the answer with no tools");
    assert.equal(result.result.toolResults.length, 2);
  } finally {
    await site.close();
  }
  assert.notEqual(EXAMPLES["run-options"], undefined);
});

test("approvalRiskThreshold critical skips the approval handler; the pre-action gate still refuses", async (t) => {
  t.mock.method(console, "log", () => {});
  const site = await startFixtureSite();
  try {
    const { result, requests } = await withReplay({ exchanges: recordedRun(site.url) }, () =>
      runApprovalThreshold(site.url)
    );
    assert.deepEqual(result.lines, [
      "browser_open: ran",
      "browser_open: refused (navigation blocked: 'tracking.example.net' is not on the allow-list [127.0.0.1])",
      "approval requests: 0",
      "pre-action decisions: allow, deny"
    ]);
    assert.equal(requests.length, 3);
    const refused = result.result.toolResults[1]!;
    assert.equal(refused.metadata?.["preActionDenied"], true, "refused by the authorizer, not the approval gate");
    assert.equal(result.result.content, "Order 1042 shipped on 2026-09-20.");
  } finally {
    await site.close();
  }
  assert.equal(EXAMPLES["run-approval-threshold"] !== undefined, true);
});

test("a syscall table refuses a principal without the browser.control grants, after the host gate allowed the open", async (t) => {
  t.mock.method(console, "log", () => {});
  const site = await startFixtureSite();
  try {
    const { result } = await withReplay({ exchanges: recordedRun(site.url) }, () => runSyscall(site.url));
    const reason = "capability 'write' on surface 'browser' (requirement 'browser.control') is not granted to principal 'agent:order-reader'.";
    assert.deepEqual(result.lines, [
      `browser_open: refused (${reason})`,
      "browser_open: refused (navigation blocked: 'tracking.example.net' is not on the allow-list [127.0.0.1])",
      "checks, in order: host gate allow, syscall deny"
    ]);
    const [denied, offList] = result.result.toolResults;
    assert.equal(denied!.metadata?.["syscallDenied"], true, "the syscall check refused the allowed open");
    assert.equal(denied!.metadata?.["unmetSurface"], "browser");
    assert.equal(offList!.metadata?.["syscallDenied"], undefined, "the gate refused the off-list open before the syscall check");
  } finally {
    await site.close();
  }
  assert.notEqual(EXAMPLES["run-syscall"], undefined);
});

test("toolConcurrency 4 still runs two browser snapshots of one turn one after the other", async (t) => {
  t.mock.method(console, "log", () => {});
  const site = await startFixtureSite();
  try {
    const { result } = await withReplay({ exchanges: recordedSnapshots(site.url) }, () => runConcurrency(site.url));
    assert.deepEqual(result.lines, [
      "tool calls: browser_open, browser_snapshot, browser_snapshot",
      "snapshots: a started, a finished, b started, b finished"
    ]);
    assert.ok(result.result.toolResults.every((call) => call.ok));
  } finally {
    await site.close();
  }
  // With approvalRiskThreshold "critical" no browser call needs approval, and browser_snapshot is
  // read-only, so only the serial marker keeps the two calls apart.
  const snapshot = createOmegaBrowserTools().find((tool) => tool.name === "browser_snapshot")!;
  assert.equal(snapshot.annotations?.readOnly, true);
  assert.equal(snapshot.annotations?.risk, "high");
  assert.equal(snapshot.annotations?.metadata?.["executionOrder"], "serial");
  assert.notEqual(EXAMPLES["run-concurrency"], undefined);
});
