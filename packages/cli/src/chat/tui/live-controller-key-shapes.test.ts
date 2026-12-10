import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configuredServers } from "../../mcp-command.js";
import { tuiSlashQuestionOf } from "../slash-question-channel.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

vi.mock("../connector-recipes.generated.js", () => ({
  WITHDRAWN_CONNECTORS: [],
  CONNECTOR_CATALOG: [{
    id: "synthetic-settings", label: "Synthetic settings", category: "dev", summary: "Synthetic connector.",
    auth: "api_key", requiresEnv: ["SYNTHETIC_CONNECT_KEY"], publisher: "vendor",
    settingsHeaders: [{ name: "X-Workspace", label: "Workspace", help: "Ordinary workspace slug." }, { name: "X-Realm", label: "Realm" }],
    server: { url: "https://mcp.settings.example/mcp", authTokenEnv: "SYNTHETIC_CONNECT_KEY", authHeader: "X-Key" }
  }]
}));

let home: string;
let env: NodeJS.ProcessEnv;
let controller: ChatTuiController;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-live-connector-settings-"));
  env = { HOME: home, OMEGA_HOME: home };
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected network request"); }));
  const provider: ModelProvider = { id: "synthetic", supports: ["text"], generate: async () => ({ content: "unused" }) };
  controller = createLiveTuiController({ args: ["--model", "synthetic", "--no-society-auto"], workspaceRoot: home,
    io: { env, provider, memory: new InMemoryMemoryStore(), workspace: home } });
});
afterEach(async () => {
  if (controller.shutdown) await controller.shutdown(); else controller.stop();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function answerSettings(workspace: string, realm?: string) {
  const questions = tuiSlashQuestionOf(controller)!;
  await vi.waitFor(() => expect(questions.pending()?.prompt).toContain("Workspace"));
  expect(questions.pending()?.prompt).toContain("Ordinary workspace slug.");
  expect(configuredServers("user", { env })).toEqual([]);
  expect(questions.answer(workspace, questions.pending()!.id)).toBe(true);
  await vi.waitFor(() => expect(questions.pending()?.prompt).toContain("Realm"));
  expect(configuredServers("user", { env })).toEqual([]);
  if (realm === undefined) expect(questions.cancel(questions.pending()!.id)).toBe(true);
  else expect(questions.answer(realm, questions.pending()!.id)).toBe(true);
}

describe("live connector settings path", () => {
  it("awaits both UI answers before persisting ordinary headers through the controller action", async () => {
    const result = controller.addConnector!("synthetic-settings");
    await answerSettings("synthetic-team", "synthetic-region");
    expect(await result).toMatchObject({ ok: true });
    expect(configuredServers("user", { env })).toEqual([{
      name: "synthetic-settings", url: "https://mcp.settings.example/mcp", authTokenEnv: "SYNTHETIC_CONNECT_KEY", authHeader: "X-Key",
      headers: { "X-Workspace": "synthetic-team", "X-Realm": "synthetic-region" }, nonSecretHeaders: ["X-Workspace", "X-Realm"]
    }]);
    expect(tuiSlashQuestionOf(controller)!.pending()).toBeUndefined();
  });

  it.each([undefined, "   "])("cancels or refuses invalid answers without a write, and permits retry (%j)", async (realm) => {
    const result = controller.addConnector!("synthetic-settings");
    await answerSettings("synthetic-team", realm);
    expect(await result).toMatchObject({ ok: false, note: expect.stringMatching(/nothing saved/i) });
    expect(configuredServers("user", { env })).toEqual([]);
    const retry = controller.addConnector!("synthetic-settings");
    await answerSettings("synthetic-team", "synthetic-region");
    expect(await retry).toMatchObject({ ok: true });
  });

  it("refuses a concurrent setup without cancelling the first question", async () => {
    const first = controller.addConnector!("synthetic-settings");
    const questions = tuiSlashQuestionOf(controller)!;
    const pending = questions.pending();
    expect(pending).toBeDefined();
    expect(await controller.addConnector!("synthetic-settings")).toMatchObject({ ok: false });
    expect(questions.pending()).toEqual(pending);
    questions.cancel(questions.pending()!.id);
    expect(await first).toMatchObject({ ok: false });
    expect(configuredServers("user", { env })).toEqual([]);
  });

  it("interrupts an active settings prompt without writing config", async () => {
    const result = controller.addConnector!("synthetic-settings");
    expect(tuiSlashQuestionOf(controller)!.pending()).toBeDefined();
    controller.interrupt();
    expect(await result).toMatchObject({ ok: false, note: expect.stringMatching(/cancelled; nothing saved/i) });
    expect(configuredServers("user", { env })).toEqual([]);
  });

  it.each([false, true])("routes a typed /connect catalog ID into the real prompt action (cancel=%s)", async (cancel) => {
    const messages: string[] = [];
    let busy = false;
    const handlers: TuiEventHandlers = {
      onMessage: (message) => { messages.push(message.text); }, onStreamDelta: () => {}, onStreamEnd: () => {},
      onTool: () => {}, onThinking: () => {}, onStatus: (status) => { if (status.busy !== undefined) busy = status.busy; },
      onApproval: () => {}, onModelOptions: () => {}, onExit: () => {}
    };
    await controller.start(handlers);
    controller.dispatchSlash!("/connect --json");
    await vi.waitFor(() => expect(messages.some((text) => text.includes('"status":"receipt-only"'))).toBe(true));
    expect(tuiSlashQuestionOf(controller)!.pending()).toBeUndefined();
    expect(configuredServers("user", { env })).toEqual([]);
    // Let the read-only dispatch release its operation before starting interactive setup.
    await vi.waitFor(() => expect(busy).toBe(false));
    controller.dispatchSlash!("/connect synthetic-settings");
    await answerSettings("synthetic-team", cancel ? undefined : "synthetic-region");
    await vi.waitFor(() => expect(messages.some((text) => cancel ? /cancelled; nothing saved/i.test(text) : /saved.*synthetic-settings/i.test(text))).toBe(true));
    expect(configuredServers("user", { env })).toHaveLength(cancel ? 0 : 1);
    expect(messages.join("\n")).not.toContain("synthetic-team");
  }, 30_000);
});
