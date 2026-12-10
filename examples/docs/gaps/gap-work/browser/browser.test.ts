// Browser sessions. The governed session provider, its content screen, the takeover window, the
// credential-safe action log, the JSONL recording and the conformance run are the real runtime
// over fixture pages; the Playwright session provider runs against a real Chromium on loopback.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromiumExecutableAvailable } from "@omega/browser-tools-provider";
import { main as guards } from "./guards.ts";
import { main as playwright } from "./playwright.ts";
import { main as recording } from "./recording.ts";
import { main as session } from "./session.ts";
import { startSite } from "./site.ts";
import { main as takeover } from "./takeover.ts";

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));

test("session: flagged content escalates the next action; a flagged domain is blocked; receipt counts", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { events } = await session();
  assert.deepEqual(printed(log), [
    "open orders: ok",
    "read page: flagged instruction_override",
    "click: ok, asked true: injection-content: instruction-shaped content flagged on origin (shop.example)",
    "open bank: blocked (flagged domain: bank)",
    "closed: passed; navigations=1, actions=1, screenshots=0, domReads=1, approvalsRequired=2, approvalsGranted=1, approvalsBlocked=1, errors=0"
  ]);
  assert.deepEqual(events.map((event) => event.kind), [
    "session.opened", "navigate", "dom.read", "content.flagged", "approval.required", "approval.granted",
    "action", "approval.required", "session.closed"
  ]);
});

test("session: with no approver every risky operation is refused", async () => {
  const { createAgentProcessRef } = await import("@omega/core");
  const { InMemoryBrowserSessionProvider } = await import("@omega/core/testing");
  const provider = new InMemoryBrowserSessionProvider();
  const agentRef = createAgentProcessRef({ id: "p", kind: "agent", agentName: "a" });
  const opened = await provider.openSession({ agentRef });
  const result = await provider.navigate(opened.id, { url: "ftp://files.example/report.csv" });
  assert.equal(result.outcome, "blocked");
  assert.deepEqual(result.approval.reasons, ["unsafe scheme: ftp"]);
  assert.equal(result.approval.granted, false);
});

test("takeover: the agent sees nothing during the hand-over, and no typed value is logged", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { entries } = await takeover();
  assert.deepEqual(printed(log), [
    "login wall: true",
    "agent screenshot during hand-over: observation_suspended",
    "During the hand-off the human: navigated to crm.example/login, entered credentials (not observed), submitted a form (email, remember).",
    "hand-back: 1 agent observation refused"
  ]);
  assert.doesNotMatch(JSON.stringify(entries), /token=abc|password/);
});

test("recording: a session survives a restart, and the recorded provider passes conformance", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { report } = await recording();
  assert.deepEqual(printed(log), [
    "after restart: open at https://docs.example/start, 3 events",
    "conformance: ok=true, 11 steps",
    "  navigate.blocked: outcome=blocked",
    "  closeSession: receipt=omega-ground-truth-receipt/v0"
  ]);
  assert.equal(report.failedStep, undefined);
});

test("guards: a repeated page state and a repeated URL or wall are reported, not blocked", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await guards();
  assert.deepEqual(printed(log), [
    "snapshot 1: progress",
    "snapshot 2: progress",
    "snapshot 3: repeated-semantic-state",
    "open 1: ok",
    "open 2: ok",
    "open 3: repeated-navigation",
    "second wall on https://search.example: repeated-origin-challenge"
  ]);
});

test("playwright: a real Chromium page is recorded, captured and closed with a receipt", async (t) => {
  assert.ok(chromiumExecutableAvailable(), "CI installs Chromium before the docs tests");
  const log = t.mock.method(console, "log", () => {});
  const site = await startSite();
  try {
    const { receipt } = await playwright(site.url);
    assert.deepEqual(printed(log), [
      'recorded a page on 127.0.0.1: "Order 1042"',
      "screenshot stored as image, sha256 64 hex",
      "closed: passed; navigations=1, actions=0"
    ]);
    assert.equal(receipt.status, "passed");
  } finally {
    await site.close();
  }
});
