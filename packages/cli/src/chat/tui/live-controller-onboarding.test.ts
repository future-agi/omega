import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pickChatConfig, projectChatConfigPath, readJsonFileSafely } from "../config.js";
import { createLiveTuiController } from "./live-controller.js";

describe("live TUI onboarding completion", () => {
  it("persists provider/model plus setup.completedAt through the live controller action", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-onboarding-"));
    try {
      const file = projectChatConfigPath(workspaceRoot);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({
        chat: {
          learning: true,
          setup: {
            projectId: "project-a",
          },
        },
      })}\n`);
      const controller = createLiveTuiController({
        args: [],
        workspaceRoot,
        io: {
          env: {
            OMEGA_HOME: path.join(workspaceRoot, ".home"),
            ANTHROPIC_API_KEY: "sk-ant-test",
          } as NodeJS.ProcessEnv,
        },
      });

      const completion = await controller.completeOnboarding?.("anthropic");

      expect(completion).toMatchObject({
        ok: true,
        backend: "anthropic",
        model: "claude-opus-5-5",
        providerId: "claude-opus-5-5",
        liveRebound: false,
      });
      const stored = pickChatConfig(readJsonFileSafely(file));
      expect(stored).toMatchObject({
        backend: "anthropic",
        learning: true,
        setup: {
          projectId: "project-a",
        },
      });
      expect(stored.model).toBeUndefined();
      expect(stored.setup?.completedAt).toEqual(expect.any(String));
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("refuses to complete setup for an unconfigured provider", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-onboarding-"));
    try {
      const file = projectChatConfigPath(workspaceRoot);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({
        chat: {
          setup: {
            projectId: "project-b",
          },
        },
      })}\n`);
      const controller = createLiveTuiController({
        args: [],
        workspaceRoot,
        io: { env: { OMEGA_HOME: path.join(workspaceRoot, ".home") } as NodeJS.ProcessEnv },
      });

      const completion = await controller.completeOnboarding?.("anthropic");

      expect(completion).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/not configured/i),
      });
      const stored = pickChatConfig(readJsonFileSafely(file));
      expect(stored.backend).toBeUndefined();
      expect(stored.model).toBeUndefined();
      expect(stored.setup?.completedAt).toBeUndefined();
      expect(stored.setup?.projectId).toBe("project-b");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("switches to a configured custom provider without requiring a relaunch", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-provider-switch-"));
    try {
      const providersFile = path.join(workspaceRoot, "providers.json");
      writeFileSync(providersFile, `${JSON.stringify({
        providers: [{
          id: "local-llama",
          label: "Local Llama",
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:1234/v1",
          apiKeyEnv: "LOCAL_LLAMA_KEY",
          defaultModel: "llama-3.1-70b",
          models: ["llama-3.1-70b", "mixtral-8x7b"],
        }],
      })}\n`);
      const controller = createLiveTuiController({
        args: [],
        workspaceRoot,
        io: {
          env: {
            OMEGA_HOME: path.join(workspaceRoot, ".home"),
            OMEGA_PROVIDERS_FILE: providersFile,
            LOCAL_LLAMA_KEY: "sk-local",
          } as NodeJS.ProcessEnv,
        },
      });

      const switched = await controller.switchModel?.("local-llama", "mixtral-8x7b");

      expect(switched).toMatchObject({
        ok: true,
        vendor: "local-llama",
        model: "mixtral-8x7b",
        providerId: "mixtral-8x7b",
        liveRebound: false,
      });
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
