// `omega hub run --live` on a local model server (Ollama, LM Studio) that the entry lists with no keys:
// it runs without --any-model. It used to stop with exit 2 ("lists no key for ollama models ... Use one
// of: ollama:qwen2.5:3b") although that model was listed. A listed cloud model with no keys still stops.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MANIFEST_FILE } from "@omega/hub";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, makeEntry, tempHub } from "./hub-test-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function recordSpawn() {
  const calls: { args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  return { calls, spawn: async (args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => (calls.push({ args, ...options }), 0) };
}

/** A temp folder of entries holding `local-model-agent`, which lists `models` as live models with no keys. */
function entryListing(models: readonly string[]): { hubDir: string; work: string } {
  const hub = tempHub();
  cleanups.push(hub.cleanup);
  const file = path.join(makeEntry(hub.hubDir, "local-model-agent", "agent"), MANIFEST_FILE);
  const manifest = JSON.parse(readFileSync(file, "utf8")) as { models: Record<string, unknown> };
  manifest.models = { keyless: "scripted", live: models.map((model) => ({ model, keys: [] })), maxCalls: 3 };
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return { hubDir: hub.hubDir, work: hub.work };
}

describe("omega hub run --live on a listed local model", () => {
  for (const { model, vendor } of [{ model: "ollama:qwen2.5:3b", vendor: "ollama" }, { model: "lmstudio:qwen2.5-7b-instruct", vendor: "lmstudio" }]) {
    it(`runs ${model} without --any-model when the entry lists it with no keys`, async () => {
      const hub = entryListing([model]);
      const { calls, spawn } = recordSpawn();
      const { io, text } = captureIo({ cwd: hub.work, env: { OMEGA_HUB_DIR: hub.hubDir }, spawn });
      expect(await hubCommand(["run", "local-model-agent", "--live", model, "--yes"], io)).toBe(0);
      expect(text()).not.toContain("lists no key");
      expect(text()).not.toContain("Warning:");
      expect(text()).toContain(`${vendor} models need no key.`);
      expect(text()).toContain(`Live run on ${model}, at most 3 model calls, on a local server.`);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.env.OMEGA_LIVE_MODEL).toBe(model);
      expect(calls[0]?.env.OMEGA_HUB_MAX_CALLS).toBe("3");
    });
  }

  it("still stops with exit 2 on a listed cloud model with no keys when its key is not set", async () => {
    const hub = entryListing(["groq:llama-3.3-70b"]);
    const { calls, spawn } = recordSpawn();
    const { io } = captureIo({ cwd: hub.work, env: { OMEGA_HUB_DIR: hub.hubDir }, spawn });
    expect(await hubCommand(["run", "local-model-agent", "--live", "groq:llama-3.3-70b", "--yes"], io)).toBe(2);
    expect(calls).toHaveLength(0);
  });
});
