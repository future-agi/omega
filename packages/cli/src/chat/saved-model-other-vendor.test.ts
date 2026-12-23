import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VENDOR_PROFILES } from "../connect/backend.js";
import { resetProviderListedModels, setProviderListedModels } from "../connect/models-dev.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { augmentArgsWithConfig, loadChatConfig } from "./config.js";

const ANTHROPIC = VENDOR_PROFILES.anthropic.defaultModel;
const OPENAI = VENDOR_PROFILES.openai.defaultModel;

let root: string;
let home: string;
let workspace: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-saved-other-vendor-"));
  home = path.join(root, "home");
  workspace = path.join(root, "work");
  mkdirSync(home);
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  env = {
    OMEGA_HOME: home,
    ANTHROPIC_API_KEY: "test-key",
    OPENAI_API_KEY: "test-key",
    GEMINI_API_KEY: "test-key",
    XAI_API_KEY: "test-key",
    MISTRAL_API_KEY: "test-key",
    OPENROUTER_API_KEY: "test-key",
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  resetProviderListedModels();
  rmSync(root, { recursive: true, force: true });
});

const saveUser = (value: unknown) =>
  writeFileSync(path.join(home, "config.json"), JSON.stringify(value));
const saveProject = (value: unknown) =>
  writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(value));

/** One start: the model asked for, and what was said about it. */
async function start(args: readonly string[] = [], interactive = false) {
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(
    (text) => (lines.push(String(text).trimEnd()), true),
  );
  const config = loadChatConfig(workspace, env);
  const resolve = () =>
    resolveChatBackend({ env }, augmentArgsWithConfig(args, config, env), {
      config,
      ...(interactive ? { onNotice: (line: string) => void lines.push(line) } : {}),
    });
  const resolved = await resolve();
  await resolve(); // a second resolution in the same session repeats no line
  vi.restoreAllMocks();
  if (!resolved.ok) throw new Error(resolved.message);
  return { model: resolved.model, lines };
}

describe("a saved model the project's provider can only refuse", () => {
  beforeEach(() => {
    saveUser({ backend: "openai", model: "gpt-5.1" });
    saveProject({ backend: "anthropic" });
  });

  it("is not sent: the provider's default runs, and one line names both models and how to choose", async () => {
    const line = (how: string) =>
      `Anthropic (Claude) does not serve your saved model gpt-5.1; using ${ANTHROPIC}. To choose another: ${how}`;
    expect(await start()).toEqual({ model: ANTHROPIC, lines: [line("--model <name>")] });
    expect(await start(["--backend", "anthropic"])).toEqual({
      model: ANTHROPIC,
      lines: [line("--model <name>")],
    });
    expect(await start([], true)).toEqual({ model: ANTHROPIC, lines: [line("/model")] });
  });

  it("holds without a saved backend, and for each provider that sells only its own models", async () => {
    for (const [model, backend, vendor] of [
      ["gpt-5.1", "anthropic", "anthropic"],
      ["claude-haiku-4-5", "openai", "openai"],
      ["claude-haiku-4-5", "xai", "xai"],
      ["gpt-5.1", "google", "google"],
    ] as const) {
      saveUser({ model });
      saveProject({ backend });
      const { lines, ...ran } = await start();
      expect(ran).toEqual({ model: VENDOR_PROFILES[vendor].defaultModel });
      expect(lines).toHaveLength(1);
    }
  });

  it("the vendor's model variable names the model that runs instead", async () => {
    env.OMEGA_ANTHROPIC_MODEL = "claude-haiku-4-5";
    const { model, lines } = await start();
    expect(model).toBe("claude-haiku-4-5");
    expect(lines).toEqual([expect.stringContaining("using claude-haiku-4-5.")]);
  });

  it("never replaces a model named by a flag or by the project file", async () => {
    expect(await start(["--model", "gpt-5.1"])).toEqual({ model: "gpt-5.1", lines: [] });
    saveProject({ backend: "anthropic", model: "gpt-5.1" });
    expect(await start()).toEqual({ model: "gpt-5.1", lines: [] });
  });

  it("leaves the person's own pair alone, whatever it holds", async () => {
    saveUser({ backend: "anthropic", model: "gpt-5.1" });
    expect(await start()).toEqual({ model: "gpt-5.1", lines: [] });
  });

  it("--backend back to the saved provider still gets the saved model", async () => {
    expect(await start(["--backend", "openai"])).toEqual({ model: "gpt-5.1", lines: [] });
    expect(OPENAI).not.toBe("gpt-5.1");
  });
});

describe("the saved model still goes to a project that names only another provider", () => {
  const model = () => loadChatConfig(workspace, env).model;

  it("when the provider takes other vendors' models or any name", () => {
    saveUser({ backend: "openai", model: "gpt-5.1" });
    for (const backend of [
      "gateway",
      "openrouter",
      "claude-code",
      "azure-openai",
      "bedrock",
      "vertex",
      "groq",
      "mistral",
      "github-copilot",
      "ollama",
      "my-own-server",
    ]) {
      saveProject({ backend });
      expect([backend, model()]).toEqual([backend, "gpt-5.1"]);
    }
  });

  it("when the catalogue does not say whose model it is", () => {
    saveProject({ backend: "anthropic" });
    for (const name of ["gpt-99-private", "openai/gpt-5.1", "ft:gpt-5.1:acme", "claude-next"]) {
      saveUser({ backend: "openai", model: name });
      expect(model()).toBe(name);
    }
  });

  it("when it is a Claude model and the provider is Google", () => {
    saveUser({ backend: "anthropic", model: "claude-haiku-4-5" });
    saveProject({ backend: "google" });
    expect(model()).toBe("claude-haiku-4-5");
  });

  it("when the requests may go to another address", () => {
    saveUser({ backend: "openai", model: "gpt-5.1" });
    saveProject({ backend: "anthropic" });
    expect(model()).toBeUndefined();
    env.ANTHROPIC_BASE_URL = "http://127.0.0.1:4000";
    expect(model()).toBe("gpt-5.1");
    delete env.ANTHROPIC_BASE_URL;
    env.AGENTCC_API_KEY = ["sk", "agentcc", "placeholder"].join("-");
    expect(model()).toBe("gpt-5.1");
    delete env.AGENTCC_API_KEY;
    saveUser({ backend: "anthropic", model: "claude-haiku-4-5" });
    saveProject({ backend: "openai" });
    env.OPENAI_BASE_URL = "http://127.0.0.1:4000/v1";
    expect(model()).toBe("claude-haiku-4-5");
  });

  it("when only a list a provider's address answered names another vendor, or names this one", () => {
    saveProject({ backend: "anthropic" });
    saveUser({ backend: "openai", model: "claude-newer-than-the-catalogue" });
    setProviderListedModels({ openai: ["claude-newer-than-the-catalogue"] }, {});
    expect(model()).toBe("claude-newer-than-the-catalogue");
    saveUser({ backend: "openai", model: "gpt-5.1" });
    expect(model()).toBeUndefined();
    setProviderListedModels({ anthropic: ["gpt-5.1"] }, {});
    expect(model()).toBe("gpt-5.1");
  });

  it("when the person's models.json lists it for that provider", () => {
    saveUser({ backend: "openai", model: "gpt-5.1" });
    saveProject({ backend: "anthropic" });
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({ version: 1, models: [{ provider: "anthropic", id: "gpt-5.1" }] }),
    );
    expect(model()).toBe("gpt-5.1");
  });
});
