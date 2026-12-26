import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { InMemoryMemoryStore, type ToolCall } from "@omega/core";
import { ChatApp } from "./tui/App.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { keyAlone, ownPromptTime } from "./tui/prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { ChatTuiController, TuiStatus } from "./tui/types.js";
import { assertMeasurement, begin, cp, emitMeasurements, measure, payload, probes, producerInput, scripted,
  type Producer } from "./approval-sanitize-test-support.js";

// Keep the real terminal notification builder, but discard its bytes instead of leaking fixture
// controls to the test reporter. Its output is measured separately by the notification spec.
vi.mock("./tui/notify.js", async (load) => {
  const real = await load<typeof import("./tui/notify.js")>();
  return { ...real, notifyTerminal: (options: Parameters<typeof real.notifyTerminal>[0]) => real.notifyTerminal(options, () => {}) };
});
const status: TuiStatus = { model: "fixture", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
  costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
let directory = "";
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "approval-sanitize-"));
  vi.stubEnv("OMEGA_HOME", join(directory, "home")); vi.stubEnv("OMEGA_BRAIN_DIR", join(directory, "brain"));
  vi.stubEnv("HOME", directory); vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1");
  vi.stubEnv("FORCE_COLOR", undefined);
  vi.stubGlobal("fetch", async () => { throw new Error("AS-O: network forbidden"); });
});
afterEach(async () => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true }); });
afterAll(emitMeasurements);
// The live controller's own makeChatApproveTool -> captureIo.confirm -> safeTuiHandlers -> App ->
// ApprovalOverlay path runs here. No confirm slot, overlay request, sanitizer or Ink Text is mocked.
for (const producer of ["SHELL", "TERMEXEC", "EDITPATH", "DELETEPATH", "WRITEADDED", "EDITUNREAD"] satisfies Producer[]) {
  for (const probe of probes) {
    const id = `AS-O-${producer}-${probe.id}`;
    it(id, async () => {
      // More lines than the window has rows, so that some stand in the opened text only. A path is one line, its line breaks as codes.
      const input = producerInput(producer, payload(probe) + "\n" + Array.from({ length: producer.endsWith("PATH") ? 160 : 60 }, (_, n) => `ordinary continuation ${n}`).join("\n"));
      const call: ToolCall = { id: "fixture-call", name: input.request.toolName, arguments: input.request.arguments };
      let approvalId: string | undefined;
      let started = false;
      const real = createLiveTuiController({ io: { provider: scripted([call]), memory: new InMemoryMemoryStore(),
        workspace: directory, env: { OMEGA_OFFLINE: "1", OMEGA_HOME: join(directory, "home"),
          OMEGA_BRAIN_DIR: join(directory, "brain"), HOME: directory, NO_COLOR: "1" },
        stdout: { write: () => true } }, workspaceRoot: directory,
        args: ["--model", "fixture", "--solo", "--no-society-auto"] });
      const controller: ChatTuiController = { ...real, async start(events) {
        await real.start({ ...events, onApproval(request) { approvalId = request.id; events.onApproval(request); } });
        started = true;
      } };
      const app = (rows: number) => <ChatApp controller={controller} initialStatus={status} theme={defaultTuiTheme}
        columns={120} rows={rows} onboarding={false} env={{ NO_COLOR: "1", OMEGA_OFFLINE: "1" }}
        detectReusableLogins={() => []} keymapStore={{ load: () => ({}), save: () => {} }} />;
      const view = render(app(40));
      try {
        await vi.waitFor(() => expect(started, `${id}: real controller started`).toBe(true), { timeout: 10_000 });
        ownPromptTime();
        real.setWorkflowMode?.("direct");
        real.submit("Perform the single fixture action.");
        await vi.waitFor(() => expect(approvalId !== undefined, `${id}: real io confirm emitted approval`).toBe(true), { timeout: 15_000 });
        await vi.waitFor(() => expect((view.lastFrame() ?? "").includes(begin), `${id}: real Ink output contains producer marker`).toBe(true));
        for (const rows of [40, 18, 9]) {
          view.rerender(app(rows));
          await new Promise((resolve) => setTimeout(resolve, 40));
          assertMeasurement(measure(`${id}-R${rows}`, "overlay", producer, probe, view.lastFrame() ?? ""), rows === 40);
        }
        view.rerender(app(40));
        await new Promise((resolve) => setTimeout(resolve, 40));
        vi.advanceTimersByTime(2_000);
        view.stdin.write("v"); await keyAlone();
        await new Promise((resolve) => setTimeout(resolve, 40));
        // A question says this below its opened text; a path of thirty lines leaves only the card with a frame.
        expect(["Nothing has run yet", "the whole request", "the whole change", "the change as previewed"]
          .some((said) => (view.lastFrame() ?? "").includes(said)), `${id}: real full view opened`).toBe(true);
        assertMeasurement(measure(`${id}-FULL`, "overlay-full-view", producer, probe, view.lastFrame() ?? ""));
        view.stdin.write(cp(27));
      } finally {
        vi.useRealTimers();
        if (approvalId !== undefined) await real.resolveApproval(approvalId, "deny");
        await real.shutdown?.(); real.stop(); view.unmount();
      }
    }, 40_000);
  }
}
