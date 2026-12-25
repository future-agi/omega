import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { ChatApp } from "./tui/App.js";
import { createManagedTuiController, type ManagedTuiClient } from "./tui/managed-controller.js";
import { createWorkspaceTuiEventAdapter } from "./tui/workspace-events.js";
import { emitWorkspaceTuiEventToHandlers } from "./tui/workspace-controller.js";
import type { ManagedStreamFrame } from "./tui/managed-stream.js";
import { ApprovalWaitingBanner } from "./tui/components/ApprovalWaitingBanner.js";
import { promptTakesEnter } from "./tui/prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { ChatTuiController, TuiApprovalRequest, TuiEventHandlers, TuiStatus } from "./tui/types.js";
import { assertMeasurement, begin, end, cp, emitMeasurements, measure, payload, probes } from "./approval-sanitize-test-support.js";

const status: TuiStatus = { model: "fixture", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
  costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
let directory = "";
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "approval-sanitize-remote-"));
  vi.stubEnv("HOME", directory); vi.stubEnv("OMEGA_HOME", directory); vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubEnv("NO_COLOR", "1"); vi.stubEnv("FORCE_COLOR", undefined);
  vi.stubGlobal("fetch", async () => { throw new Error("AS-M: network forbidden"); }); });
afterEach(async () => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true }); });
afterAll(emitMeasurements);
for (const field of ["TITLE", "FACTOR", "URL", "F23", "DETAIL", "KIND", "SUMMARY"] as const) for (const probe of probes) {
  const id = `AS-M-${field}-${probe.id}`;
  it(id, async () => {
    // Close the C1 string/CSI spans before the end marker so Ink cannot consume that marker.
    const value = probe.id === "H06" && (field === "F23" || field === "TITLE")
      ? begin + probe.value + cp(7) + "~" + end : payload(probe);
    const conversation = { id: "fixture-conversation", status: "active" as const, phase: "thinking" };
    const message = { id: "fixture-message", role: "user" as const, text: "fixture" };
    let ended = false;
    let release: (() => void) | undefined;
    const queue: ManagedStreamFrame[] = [];
    const stream: AsyncIterable<ManagedStreamFrame> = { async *[Symbol.asyncIterator]() {
      while (!ended) { const next = queue.shift(); if (next !== undefined) yield next;
        else await new Promise<void>((resolve) => { release = resolve; }); }
    } };
    let submissions = 0;
    const client: ManagedTuiClient = { runs: {
      streamEvents: () => stream, create: async () => ({ conversation, firstMessage: message }),
      get: async () => ({ conversation, messages: [message], artifacts: [] }),
      list: async () => ({ conversations: [conversation] }),
      steer: async () => ({ message, duplicate: false }),
      controlStatus: async () => ({ runStatus: "active" as const, phase: "thinking" }),
      cancel: async () => ({}), pause: async () => ({}), resume: async () => ({}), stop: async () => ({}),
      taskTree: async () => ({}), evidence: async () => ({})
    }, workspaceAdmin: { resolveApproval: async () => { submissions += 1;
      if (field === "F23") throw new Error(value); return {}; } }, apiBaseUrl: () => "http://127.0.0.1:8787" };
    const real = createManagedTuiController({ client, workspaceRoot: directory,
      stateStore: { load: () => undefined, save: () => {}, clear: () => {} } });
    let events: TuiEventHandlers | undefined;
    let request: TuiApprovalRequest | undefined;
    // Managed resolveApproval currently swallows rejection into a transcript message. For F23 use
    // the scripted failing backend contract that App's real submission hook consumes; never inject
    // an error prop or manufacture a notice. Other rows retain the actual remote controller.
    const controller: ChatTuiController = { ...real,
      ...(field === "F23" ? { resolveApproval: async () => { submissions += 1; throw new Error(value); } } : {}),
      async start(next) {
      events = { ...next, onApproval(approval) { request = approval; next.onApproval(approval); } };
      await real.start(events);
    } };
    const app = (rows: number) => <ChatApp controller={controller} initialStatus={status} theme={defaultTuiTheme}
      columns={120} rows={rows} onboarding={false} env={{ NO_COLOR: "1" }} detectReusableLogins={() => []}
      keymapStore={{ load: () => ({}), save: () => {} }} />;
    const view = render(app(40));
    try {
      await vi.waitFor(() => expect(events !== undefined, `${id}: App installed controller events`).toBe(true));
      if (field === "DETAIL" || field === "KIND" || field === "SUMMARY") {
        const adapter = createWorkspaceTuiEventAdapter();
        for (const event of adapter.apply({ schemaVersion: "omega-workspace/v1", seq: 1,
          conversationId: conversation.id, at: "2026-01-01T00:00:00.000Z", type: "approval_request",
          approval: { id: "fixture-approval", title: "fixture", risk: "high",
            detail: field === "DETAIL" ? value : "ordinary detail",
            proposedAction: { kind: field === "KIND" ? value : "command", summary: field === "SUMMARY" ? value : "fixture" } } })) {
          emitWorkspaceTuiEventToHandlers(event, events!);
        }
      } else {
        real.submit("fixture");
        await new Promise((resolve) => setTimeout(resolve, 40));
        queue.push({ id: 1, event: { seq: 1, type: "approval_request", conversationId: conversation.id,
          approval: { id: "fixture-approval", conversationId: conversation.id,
            title: field === "TITLE" ? value : "fixture", risk: "high",
            ...(field === "FACTOR" ? { detail: value } : {}),
            ...(field === "URL" ? { takeover: { kind: "browser_login_takeover", loginUrl: "http://127.0.0.1/" + value } } : {}) } } });
        release?.();
      }
      await vi.waitFor(() => expect(request !== undefined, `${id}: real remote producer emitted approval`).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (field === "F23") {
        await promptTakesEnter();
        view.stdin.write(cp(27));
        await vi.waitFor(() => expect(submissions === 1 && (view.lastFrame() ?? "").includes("Submission failed:"),
          `${id}: real submission rejection reached F23`).toBe(true));
      }
      await vi.waitFor(() => expect((view.lastFrame() ?? "").includes(begin), `${id}: data reached actual Ink frame`).toBe(true));
      for (const rows of [40, 18, 9]) {
        view.rerender(app(rows)); await new Promise((resolve) => setTimeout(resolve, 40));
        assertMeasurement(measure(`${id}-R${rows}`, field === "F23" ? "f23" : "remote-managed-variants", field, probe, view.lastFrame() ?? ""), rows === 40);
      }
      if (field === "TITLE" || field === "SUMMARY") {
        // Actual remote producer request -> real banner component under Ink; wide enough not to cap fixture data.
        const banner = render(<ApprovalWaitingBanner theme={defaultTuiTheme} request={request!} pendingCount={1} columns={240} />);
        try { assertMeasurement(measure(`${id}-BANNER`, "waiting-banner", "summary", probe, banner.lastFrame() ?? ""), probe.id === "P0"); }
        finally { banner.unmount(); }
      }
    } finally { ended = true; release?.(); real.stop(); view.unmount(); }
  }, 15_000);
}
