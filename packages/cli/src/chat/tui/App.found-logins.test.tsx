import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);
const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const waysReadable = () => new Promise((resolve) => setTimeout(resolve, 700));

describe("sign-ins of other tools in a new chat, with the real look at the machine", () => {
  it("offers a sign-in only when its file is there and managed settings allow it", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-app-found-"));
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
    for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "LOCALAPPDATA"]) vi.stubEnv(name, "");
    mkdirSync(path.join(home, "bin"));
    writeFileSync(path.join(home, "bin", "claude"), "exit 1\n", { mode: 0o755 });
    const env = { HOME: home, OMEGA_HOME: path.join(home, ".omega"), PATH: path.join(home, "bin") };
    const base = createMockTuiController({ schedule: () => {} });
    const loginReuse = vi.fn(async () => ({ ok: false as const, reason: "not in this test" }));
    const controller = {
      ...base,
      start(h: TuiEventHandlers) {
        h.onModelOptions([
          {
            vendor: "openai",
            label: "OpenAI",
            defaultModel: "gpt-5.6-terra",
            configured: false,
            via: "none",
          },
        ]);
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      loginReuse,
    };
    /** A first start: the ways to connect, with what was found on this machine. */
    const start = async () => {
      const app = render(
        <ChatApp
          controller={controller}
          initialStatus={STATUS}
          onboarding
          autoOpenLoginMenu
          columns={100}
          env={env}
        />,
      );
      await vi.waitFor(() => expect(app.lastFrame() ?? "").toContain("Connect a model"));
      return app;
    };
    try {
      // The `claude` program is on the PATH. Nobody may be signed in to it: that is looked at when its line is chosen.
      const program = await start();
      expect(program.lastFrame() ?? "").toMatch(/Use a login found on this computer: Claude Code\s*$/m);
      program.unmount();

      mkdirSync(path.join(home, ".codex"));
      writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
      const found = await start();
      expect(found.lastFrame() ?? "").toContain("Use a login found on this computer: Codex, Claude Code");
      found.unmount();

      writeFileSync(
        path.join(home, "managed.json"),
        JSON.stringify({ auth: { allowedProviders: ["github-copilot"] } }),
      );
      setManagedSettingsSystemPathForTests(path.join(home, "managed.json"));
      const refused = await start();
      expect(refused.lastFrame() ?? "").not.toMatch(/found on this computer|Codex|Claude Code/);
      refused.unmount();

      mkdirSync(path.join(home, ".config", "github-copilot"), { recursive: true });
      writeFileSync(path.join(home, ".config", "github-copilot", "apps.json"), "{}");
      const allowed = await start();
      expect(allowed.lastFrame() ?? "").toMatch(/Use a login found on this computer: GitHub Copilot\s*$/m);
      expect(loginReuse).not.toHaveBeenCalled();
      await waysReadable();
      allowed.stdin.write("3");
      await vi.waitFor(() => expect(loginReuse).toHaveBeenCalledWith(["github-copilot"]));
      allowed.unmount();
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
