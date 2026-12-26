import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Text } from "ink";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthMethod, AuthOverlayProps } from "./components/AuthOverlay.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

// The production menu does NOT offer reuse or browser-openai. This seam deliberately exercises their
// retained handlers without changing the offered surface, to pin all three completion-reason branches.
const selection = vi.hoisted(() => ({ method: "reuse" as AuthMethod }));
vi.mock("./components/AuthOverlay.js", async (original) => ({
  ...(await original<typeof import("./components/AuthOverlay.js")>()),
  AuthOverlay: function HandlerProbe({ onChoose }: AuthOverlayProps) {
    useEffect(() => { onChoose(selection.method); }, []);
    return <Text>synthetic retained-handler probe</Text>;
  }
}));
const { ChatApp } = await import("./App.js");
const { createTrackedInkRenderer } = await import("./ink-test-renderer.test-helper.js");
const { render, cleanup } = createTrackedInkRenderer();
const roots: string[] = [];
afterEach(() => { cleanup(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const STATUS: TuiStatus = { model: "echo", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("retained auth handlers preserve a refused onboarding completion", () => {
  for (const method of ["reuse", "browser-openai", "apikey"] as const) {
    it(`${method}: successful authentication still shows the controller's setup refusal`, async () => {
      selection.method = method;
      const root = mkdtempSync(path.join(os.tmpdir(), "tui2-retained-")); roots.push(root);
      const workspaceRoot = path.join(root, "ws"); mkdirSync(workspaceRoot);
      const completeOnboarding = vi.fn(() => ({ ok: false as const, reason: `setup refused after ${method}` }));
      const loginReuse = vi.fn(async () => ({ ok: true, vendor: "openai" }));
      const loginOAuth = vi.fn(async () => ({ ok: true, vendor: "openai" }));
      let connected = (): void => {};
      const loginApiKey = vi.fn(async () => { connected(); return { ok: true, vendor: "openai" }; });
      const controller: ChatTuiController = {
        start(h) { h.onModelOptions([{ vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: method !== "apikey", via: "none" }]); connected = () => { h.onModelOptions([{ vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "connect" }]); }; h.onStatus({ busy: false, statusLabel: "ready" }); }, stop() {}, submit() {}, interrupt() {}, resolveApproval() {},
        completeOnboarding, loginReuse, loginOAuth, loginApiKey
      };
      const { stdin, lastFrame } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={150} onboarding autoOpenLoginMenu
        workspaceRoot={workspaceRoot} env={{ HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain") }}
        keymapStore={{ load: () => ({}), save: () => {} }} detectReusableLogins={() => []} />);
      if (method === "apikey") {
        await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter saves · Esc back")); await tick();
        stdin.write("synthetic-example-value"); await new Promise((r) => setTimeout(r, 400)); stdin.write("\r"); // the menu opened by itself: Enter counts when it comes alone
        await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Which company is this key from?")); await new Promise((r) => setTimeout(r, 60));
        stdin.write("openai"); await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ OpenAI")); stdin.write("\r");
      }
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI is connected. Choose a model:")); await new Promise((r) => setTimeout(r, 900));
      stdin.write("gpt-5.5"); await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ gpt-5.5")); await new Promise((r) => setTimeout(r, 400)); stdin.write("\r");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`setup refused after ${method}.`));
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI is connected. Choose a model:")); // for another try
      expect(lastFrame() ?? "").not.toMatch(/TUI-PROVIDER-002|setup complete/);
      expect(completeOnboarding).toHaveBeenCalledWith("openai", "gpt-5.5");
      expect(loginReuse).toHaveBeenCalledTimes(method === "reuse" ? 1 : 0);
      if (method === "reuse") expect(loginReuse).toHaveBeenCalledWith(["codex", "claude-code", "github-copilot"]);
      expect(loginOAuth).toHaveBeenCalledTimes(method === "browser-openai" ? 1 : 0);
      expect(loginApiKey).toHaveBeenCalledTimes(method === "apikey" ? 1 : 0);
    });
  }
});
