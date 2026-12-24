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
const rowsReadable = () => new Promise((resolve) => setTimeout(resolve, 700));

describe("sign-ins of other tools in a new chat, with the real look at the machine", () => {
  it("offers a sign-in only when its file is there and managed settings allow it, on the start screen and in the login menu", async () => {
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
    const start = async () => {
      const app = render(
        <ChatApp
          controller={controller}
          initialStatus={STATUS}
          onboarding
          columns={100}
          env={env}
        />,
      );
      await vi.waitFor(() => expect(app.lastFrame() ?? "").toContain("1. connect a model"));
      return app;
    };
    const menu = async (app: Awaited<ReturnType<typeof start>>) => {
      await rowsReadable();
      app.stdin.write("\r");
      await vi.waitFor(() => expect(app.lastFrame() ?? "").toContain("1. Use an API key"));
      return app.lastFrame() ?? "";
    };
    try {
      // The `claude` program is on the PATH, but nobody may be signed in to it.
      const program = await start();
      expect(program.lastFrame() ?? "").not.toMatch(/found on this machine|Claude sign-in/);
      expect(await menu(program)).toContain("2. Check and reuse Anthropic Claude Code login");
      program.unmount();

      mkdirSync(path.join(home, ".codex"));
      writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
      const found = await start();
      expect(found.lastFrame() ?? "").toContain("3. use your ChatGPT sign-in from Codex");
      expect(found.lastFrame() ?? "").not.toContain("Claude sign-in");
      found.unmount();

      writeFileSync(
        path.join(home, "managed.json"),
        JSON.stringify({ auth: { allowedProviders: ["github-copilot"] } }),
      );
      setManagedSettingsSystemPathForTests(path.join(home, "managed.json"));
      const refused = await start();
      expect(refused.lastFrame() ?? "").not.toContain("found on this machine");
      const rows = await menu(refused);
      expect(rows).not.toMatch(/ChatGPT \(Codex\) login|Claude Code login/);
      refused.stdin.write(/(\d)\. Reuse existing login/.exec(rows)![1]!);
      await vi.waitFor(() => expect(loginReuse).toHaveBeenCalledWith(["github-copilot"]));
      refused.unmount();
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
