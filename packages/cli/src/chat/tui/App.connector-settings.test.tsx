import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configuredServers } from "../../mcp-command.js";
import { tuiSlashQuestionOf } from "../slash-question-channel.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiStatus } from "./types.js";

vi.mock("../connector-recipes.generated.js", () => ({
  WITHDRAWN_CONNECTORS: [],
  CONNECTOR_CATALOG: [{
    id: "synthetic-settings", label: "Synthetic settings", category: "dev", summary: "Synthetic connector.", auth: "api_key", publisher: "vendor",
    settingsHeaders: [{ name: "X-Workspace", label: "Workspace slug" }],
    server: { url: "https://mcp.settings.example/mcp", authTokenEnv: "SYNTHETIC_CONNECT_KEY", authHeader: "X-Key" }
  }]
}));
// Start on the connector step, but retain the real wizard's keyboard handling and App callback.
vi.mock("./components/OnboardingWizard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/OnboardingWizard.js")>();
  return { ...actual, OnboardingWizard: (props: ComponentProps<typeof actual.OnboardingWizard>) =>
    <actual.OnboardingWizard {...props} initialState={props.initialState ?? {
      mode: "guided", modeSel: 0, step: actual.WIZARD_STEPS.indexOf("connectors"), modelSel: 0, connectorSel: 0
    }} /> };
});
const { render, cleanup } = createTrackedInkRenderer();
const STATUS: TuiStatus = { model: "synthetic", branch: "fixture", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
  costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("onboarding connector settings", () => {
  it.each([false, true])("hands keyboard ownership to settings, awaits completion and restores the wizard (cancel=%s)", async (cancel) => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-app-settings-"));
    const env = { HOME: home, OMEGA_HOME: home };
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", home);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected network request"); }));
    const controller = createLiveTuiController({ args: [], workspaceRoot: home, io: { env } });
    // No model/runtime startup is needed for this UI-to-config path.
    vi.spyOn(controller, "start").mockImplementation(() => {});
    const add = vi.spyOn(controller, "addConnector");
    try {
      const { stdin, lastFrame } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding columns={100} rows={35} env={env} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Synthetic settings"));
      stdin.write(" ");
      await vi.waitFor(() => expect(tuiSlashQuestionOf(controller)!.pending()?.prompt).toContain("Workspace slug"));
      expect(configuredServers("user", { env })).toEqual([]);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Workspace slug"));
      const questions = tuiSlashQuestionOf(controller)!;
      const displayedId = questions.pending()!.id;
      if (cancel) {
        const interrupt = vi.spyOn(controller, "interrupt").mockImplementation(() => {});
        const cancelQuestion = vi.spyOn(questions, "cancel").mockReturnValueOnce(false);
        stdin.write("\u001b");
        await vi.waitFor(() => expect(cancelQuestion).toHaveBeenCalledWith(displayedId));
        expect(interrupt).not.toHaveBeenCalled();
        expect(questions.pending()?.id).toBe(displayedId);
        stdin.write("\u001b");
      } else {
        const submit = vi.spyOn(controller, "submit").mockImplementation(() => {});
        const answer = vi.spyOn(questions, "answer").mockReturnValueOnce(false);
        stdin.write("retired-team");
        await vi.waitFor(() => expect(lastFrame() ?? "").toContain("retired-team"));
        stdin.write("\r");
        await vi.waitFor(() => expect(answer).toHaveBeenCalledWith("retired-team", displayedId));
        expect(submit).not.toHaveBeenCalled();
        expect(questions.pending()?.id).toBe(displayedId);
        stdin.write("synthetic-team");
        await vi.waitFor(() => expect(lastFrame() ?? "").toContain("synthetic-team"));
        stdin.write("\r");
      }
      await vi.waitFor(() => expect(tuiSlashQuestionOf(controller)!.pending()).toBeUndefined());
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Synthetic settings"));
      expect(add).toHaveBeenCalledTimes(1);
      expect(configuredServers("user", { env })).toHaveLength(cancel ? 0 : 1);
      if (cancel) expect(lastFrame() ?? "").toMatch(/cancelled; nothing saved/i);
      else expect(configuredServers("user", { env })[0]?.headers).toEqual({ "X-Workspace": "synthetic-team" });
    } finally {
      cleanup();
      controller.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
