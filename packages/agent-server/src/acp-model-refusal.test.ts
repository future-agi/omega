// The host's model policy on the ACP backend: `omega acp` passes the check of the managed settings file.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { createOmegaAcpBackend } from "./acp-server.js";

describe("an ACP backend whose host refuses a model", () => {
  it("fails the prompt with the host's words before the model is called, and asks again at the next prompt", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-acp-refusal-"));
    let calls = 0,
      refused: string | undefined = 'Model "a" is refused.';
    const provider: ModelProvider = {
      id: "vendor:a",
      supports: ["text"],
      generate: async () => {
        calls += 1;
        return { content: "ok" };
      },
    };
    const asked: string[] = [];
    const backend = createOmegaAcpBackend({
      provider,
      env: { OMEGA_HOME: root },
      modelRefusal: (model) => {
        asked.push(model.id);
        return refused;
      },
    });
    const prompt = () =>
      backend.runPrompt({
        session: {
          sessionId: "acp-refusal",
          cwd: root,
          mode: "read-only",
          mcpServers: [],
          history: [],
          createdAt: new Date().toISOString(),
        },
        prompt: [{ type: "text", text: "hi" }],
        signal: new AbortController().signal,
        emitUpdate: () => undefined,
        requestPermission: async () => ({ outcome: "cancelled" }),
      });
    try {
      await expect(prompt()).rejects.toThrow('Model "a" is refused.');
      expect(calls).toBe(0);
      refused = undefined;
      expect(await prompt()).toMatchObject({ stopReason: "end_turn" });
      expect({ calls, asked }).toEqual({ calls: 1, asked: ["vendor:a", "vendor:a"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
