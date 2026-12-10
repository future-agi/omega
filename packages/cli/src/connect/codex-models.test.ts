import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CODEX_SUPPORTED_MODELS } from "./backend.js";
import {
  codexModelVerbosity,
  codexSupportedModels,
  isCodexSupportedModel,
  readCodexListedModels
} from "./codex-models.js";

const homes: string[] = [];
function codexHome(cache?: unknown): NodeJS.ProcessEnv {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-codex-models-"));
  homes.push(dir);
  if (cache !== undefined) {
    writeFileSync(path.join(dir, "models_cache.json"), typeof cache === "string" ? cache : JSON.stringify(cache));
  }
  return { CODEX_HOME: dir } as NodeJS.ProcessEnv;
}
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Codex backend model list", () => {
  it("reads only listed models from Codex's cache, in the backend's priority order", () => {
    const env = codexHome({
      models: [
        { slug: "gpt-6-luna", visibility: "list", priority: 3 },
        { slug: "codex-auto-review", visibility: "hide", priority: 43 },
        { slug: "gpt-6-astra", visibility: "list", priority: 1 },
        { slug: "gpt-reserve", visibility: "hide", priority: 3 }
      ]
    });
    expect(readCodexListedModels(env)).toEqual(["gpt-6-astra", "gpt-6-luna"]);
  });

  it("falls back to the static floor when the cache is missing or malformed", () => {
    expect(readCodexListedModels(codexHome())).toEqual([]);
    expect(readCodexListedModels(codexHome("{not json"))).toEqual([]);
    expect(readCodexListedModels(codexHome({ models: "nope" }))).toEqual([]);
    expect(codexSupportedModels(codexHome())).toEqual([...CODEX_SUPPORTED_MODELS]);
  });

  it("the static floor carries the gpt-6 family measured live on the Codex backend", () => {
    expect(CODEX_SUPPORTED_MODELS).toEqual(expect.arrayContaining(["gpt-6-luna", "gpt-6-sol", "gpt-6-astra"]));
  });

  it("unions a model only the cache knows with the static floor, cache first", () => {
    const env = codexHome({ models: [{ slug: "gpt-7-nova", visibility: "list", priority: 1 }] });
    const all = codexSupportedModels(env);
    expect(all[0]).toBe("gpt-7-nova");
    expect(all).toEqual(expect.arrayContaining([...CODEX_SUPPORTED_MODELS]));
    expect(isCodexSupportedModel("gpt-7-nova", env)).toBe(true);
    expect(isCodexSupportedModel("openai/gpt-6-luna", env)).toBe(true);
    expect(isCodexSupportedModel("gpt-9-typo", env)).toBe(false);
  });
});

describe("Codex backend model verbosity (Codex CLI parity)", () => {
  const catalog = {
    models: [
      { slug: "gpt-6-luna", visibility: "list", support_verbosity: true, default_verbosity: "low" },
      { slug: "gpt-5.6-sol", visibility: "list", support_verbosity: true, default_verbosity: "medium" },
      { slug: "gpt-6-astra", visibility: "list", support_verbosity: false, default_verbosity: "low" },
      { slug: "gpt-5.5", visibility: "list", support_verbosity: true, default_verbosity: null },
      { slug: "gpt-reserve", visibility: "hide", support_verbosity: true, default_verbosity: "high" }
    ]
  };

  it("returns the catalog row's default for a model that supports verbosity", () => {
    const env = codexHome(catalog);
    expect(codexModelVerbosity("gpt-6-luna", env)).toBe("low");
    expect(codexModelVerbosity("openai/gpt-6-luna", env)).toBe("low");
    expect(codexModelVerbosity("gpt-5.6-sol", env)).toBe("medium");
    expect(codexModelVerbosity("gpt-reserve", env)).toBe("high");
  });

  it("a valid OMEGA_CHAT_VERBOSITY wins; an invalid one falls back to the catalog default", () => {
    expect(codexModelVerbosity("gpt-6-luna", { ...codexHome(catalog), OMEGA_CHAT_VERBOSITY: "HIGH" })).toBe("high");
    expect(codexModelVerbosity("gpt-5.5", { ...codexHome(catalog), OMEGA_CHAT_VERBOSITY: "medium" })).toBe("medium");
    expect(codexModelVerbosity("gpt-6-luna", { ...codexHome(catalog), OMEGA_CHAT_VERBOSITY: "chatty" })).toBe("low");
  });

  it("is undefined for an unknown model, an unsupported model, a missing default, or an unreadable cache", () => {
    const withOverride = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, OMEGA_CHAT_VERBOSITY: "low" });
    expect(codexModelVerbosity("gpt-9-typo", withOverride(codexHome(catalog)))).toBeUndefined();
    expect(codexModelVerbosity("gpt-6-astra", withOverride(codexHome(catalog)))).toBeUndefined();
    expect(codexModelVerbosity("gpt-5.5", codexHome(catalog))).toBeUndefined();
    expect(codexModelVerbosity("gpt-6-luna", withOverride(codexHome()))).toBeUndefined();
    expect(codexModelVerbosity("gpt-6-luna", withOverride(codexHome("{not json")))).toBeUndefined();
  });
});
