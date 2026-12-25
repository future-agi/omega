import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MODELS_DEV_REFUSED_PROVIDERS } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unknownBackendMessage } from "./backend-name-refusal.js";
import { resolveBackendProvider } from "./backend-provider.js";
import { chatProviderFlagMessage } from "./chat-command/provider-flag-refusal.js";
import { formatModelWithoutBackendMessage } from "./chat/backend-resolution.js";
import { buildChatStartupActionableFailure } from "./chat/startup-runtime.js";
import { unknownVendorMessage } from "./connect/vendor-argument.js";
import { goneProvider, goneProviderMessage } from "./gone-provider.js";
import { modelCatalogList } from "./model-catalog-list.js";
import { providersCommand } from "./providers/providers-command.js";

const ADD =
  "omega provider add --openai-compatible https://api.inference.net/v1 --id inference --auth-env INFERENCE_API_KEY --discover";
const MOVED = "Inference.net has moved to https://api.inference.net/v1";

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-gone-provider-"));
  env = { OMEGA_HOME: home };
  vi.stubEnv("OMEGA_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function run(
  command: (args: readonly string[], io: never) => Promise<number>,
  args: readonly string[],
): Promise<string> {
  const lines: string[] = [];
  const stream = { write: (chunk: string) => (lines.push(chunk), true) };
  await command(args, { stdout: stream, stderr: stream, env } as never);
  return lines.join("");
}

/** What each command says to a provider name it does not know. */
async function answers(name: string): Promise<Record<string, string>> {
  const failure = (backend: string, detail: string): string =>
    JSON.stringify(buildChatStartupActionableFailure({ backend, model: "example", detail }));
  return {
    backend: unknownBackendMessage({ lead: "no backend", typed: name, env }),
    chatProvider: chatProviderFlagMessage(["--provider", name], env),
    chatCard: failure(name, `unknown custom provider: ${name}`),
    modelCard: failure("echo", formatModelWithoutBackendMessage(`${name}/example`)),
    model: formatModelWithoutBackendMessage(`${name}:example`),
    login: unknownVendorMessage(name, "login"),
    add: await run(providersCommand, ["add", name, "--key", "test-key"]),
    check: await run(providersCommand, ["check", `${name}/example`]),
    models: await run(modelCatalogList, ["--provider", name]),
  };
}

describe("a provider whose service closed or moved", () => {
  it("is the same one the core package refuses", () => {
    for (const [id, reason] of Object.entries(MODELS_DEV_REFUSED_PROVIDERS)) {
      if (id === "github-copilot") continue;
      const gone = goneProvider(id);
      if (gone?.moved === undefined) {
        expect([id, reason]).toEqual([id, "the service has closed"]);
        expect(gone?.what).toMatch(/ has closed$/u);
      } else expect(gone.what.endsWith(reason.replace(/^its API moved/u, "has moved"))).toBe(true);
    }
    expect(goneProvider("openai")).toBeUndefined();
  });

  it("is named with its new address and the command that adds it", async () => {
    for (const [where, text] of Object.entries(await answers("inference"))) {
      expect(text, where).toContain(MOVED);
      expect(text, where).toContain(ADD);
      expect(text, where).not.toMatch(/not shown|Unknown provider|Known:/u);
    }
  });

  it("is said to have closed, with another provider as the next step", async () => {
    for (const [where, text] of Object.entries(await answers("lilac"))) {
      expect(text, where).toContain("Lilac has closed");
      expect(text, where).toMatch(/another/u);
      expect(text, where).not.toMatch(/not shown|Unknown provider/u);
    }
  });

  it("is named the same by `omega run`, `omega web` and the others that take --backend, with and without a model", async () => {
    const refusal = (...args: string[]) => resolveBackendProvider(["--backend", ...args], env);
    for (const name of ["inference", "Lilac"]) {
      const message = goneProviderMessage(name, env)?.replace(
        /Then: .*/u,
        "Then: run this command again with --model <model>",
      );
      expect(await refusal(name)).toEqual({ ok: false, message });
      expect(await refusal(name, "--model", "example")).toEqual({ ok: false, message });
    }
    expect(await refusal("opencode-go")).toMatchObject({
      ok: false,
      message: expect.stringContaining("OpenCode Go has moved to"),
    });
    // Its old address still answers, so a run that names a model and has a key goes there as before.
    env = { ...env, OPENCODE_API_KEY: "test-key" };
    expect(await refusal("opencode-go", "--model", "example")).toMatchObject({ ok: true });
    expect(await refusal("cohere")).toMatchObject({
      message: expect.stringContaining("unknown custom provider: cohere"),
    });
  });

  it("is never one the person saved with an own address", async () => {
    const own = "http://127.0.0.1:9/v1";
    expect(goneProvider("lilac", env)).toBeDefined();
    await run(providersCommand, ["add", "--openai-compatible", own, "--id", "lilac", "--keyless"]);
    for (const [where, text] of Object.entries(await answers("lilac"))) {
      expect(text, where).not.toContain("Lilac has closed");
    }
    const file = path.join(home, "own.json");
    const inference = {
      id: "inference",
      label: "Own",
      kind: "openai-compatible",
      baseUrl: own,
      apiKeyEnv: "OWN_KEY",
      defaultModel: "example",
      models: ["example"],
    };
    writeFileSync(file, JSON.stringify({ providers: [inference] }));
    expect(goneProviderMessage("inference", env)).toContain(MOVED);
    expect(
      goneProviderMessage("inference", { ...env, OMEGA_PROVIDERS_FILE: file }),
    ).toBeUndefined();
    expect(unknownVendorMessage("inference", "login")).toContain(MOVED);
    vi.stubEnv("OMEGA_PROVIDERS_FILE", file);
    expect(unknownVendorMessage("inference", "login")).not.toContain(MOVED);
    writeFileSync(path.join(home, "models.yaml"), `providers:\n  crof:\n    baseUrl: ${own}\n`);
    expect(unknownVendorMessage("crof", "login")).not.toContain("CrofAI has closed");
    // A model with that word in its name is no provider of that name.
    writeFileSync(path.join(home, "models.yaml"), "models:\n  - id: llmtech-large\n");
    expect(unknownVendorMessage("llmtech", "login")).toContain("LLM Tech has closed");
  });
});
