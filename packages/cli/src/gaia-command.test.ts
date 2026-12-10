import { describe, it, expect, vi } from "vitest";
import { buildTierSolve, extractAnswerText, gaiaCommand, gaiaModelTiers, parseEnvFile } from "./gaia-command.js";
import { DEFAULT_GEMINI_FLASH_MODEL, DEFAULT_GPT_MODEL, DEFAULT_OPUS_MODEL, resolveModelTiers, type ModelTier } from "./model-resolver.js";
import type { ModelProvider, runAgent } from "@omega/core";

const tier = (name: string, spec: string): ModelTier => ({ name, spec, provider: { id: spec } as unknown as ModelProvider });

describe("gaia-command glue", () => {
  it("extractAnswerText handles string and text-part content", () => {
    expect(extractAnswerText({ content: "Paris" })).toBe("Paris");
    expect(extractAnswerText({ content: [{ type: "text", text: "Par" }, { type: "text", text: "is" }] })).toBe("Paris");
    expect(extractAnswerText({})).toBe("");
  });

  it("buildTierSolve advances to the next tier on a provider error, reports who served", async () => {
    const tiers = [tier("gemini-flash", "gemini:gemini-2.0-flash"), tier("gpt-5.5", "openai:gpt-5.5")];
    const fakeRun = (async (agent: { model: string }) => {
      if (agent.model === "gemini:gemini-2.0-flash") throw new Error("429 quota exceeded");
      return { content: "  Tokyo " };
    }) as unknown as typeof runAgent;
    const solve = buildTierSolve(tiers, { runAgentFn: fakeRun });
    const out = await solve("Capital of Japan?", { id: "t1" });
    expect(out.answer).toBe("Tokyo");
    expect(out.servedBy).toBe("gpt-5.5");
  });

  it("buildTierSolve throws only when EVERY tier fails", async () => {
    const tiers = [tier("gemini-flash", "gemini:gemini-2.0-flash")];
    const fakeRun = (async () => {
      throw new Error("all down");
    }) as unknown as typeof runAgent;
    await expect(buildTierSolve(tiers, { runAgentFn: fakeRun })("q", { id: "t" })).rejects.toThrow(/all down/);
  });

  it("parseEnvFile parses KEY=VALUE with comments and quotes", () => {
    const env = parseEnvFile('# comment\nGOOGLE_API_KEY=abc\nOPENAI_API_KEY="x y"\n\nNOEQUALS');
    expect(env.GOOGLE_API_KEY).toBe("abc");
    expect(env.OPENAI_API_KEY).toBe("x y");
    expect(env.NOEQUALS).toBeUndefined();
  });

  it("--model provider:model builds one tier from that spec, with the key from the merged env", () => {
    const seen: Array<[string, string | undefined]> = [];
    const tiers = gaiaModelTiers({
      model: "openai:gpt-4o-mini",
      env: { OPENAI_API_KEY: "from-env-file" },
      providerFactory: (spec, env) => {
        seen.push([spec, env.OPENAI_API_KEY]);
        return { id: spec } as unknown as ModelProvider;
      }
    });
    expect(tiers.map((t) => [t.name, t.spec])).toEqual([["openai:gpt-4o-mini", "openai:gpt-4o-mini"]]);
    expect(seen).toEqual([["openai:gpt-4o-mini", "from-env-file"]]);
  });

  it("without --model, the tier chain comes from the env as before", () => {
    expect(gaiaModelTiers({ env: {} })).toEqual([]);
  });

  it("refuses a --model without a provider prefix, and prints --model and the scorer in its usage", async () => {
    const writes: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await gaiaCommand(["run", "--tasks", "missing.json", "--model", "gpt-4o"])).toBe(2);
    } finally {
      process.stderr.write = original;
    }
    expect(writes.join("")).toContain("--model must be <provider>:<model>");
    const out: string[] = [];
    const originalOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await gaiaCommand(["--help"]);
    } finally {
      process.stdout.write = originalOut;
    }
    expect(out.join("")).toContain("[--model <provider:model>]");
  });
});

describe("omega gaia --help", () => {
  async function help(argv: string[]): Promise<{ code: number; text: string }> {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      return { code: await gaiaCommand(argv), text: writes.join("") };
    } finally {
      spy.mockRestore();
    }
  }

  it("describes the tasks file, the model chain and the credentials each model needs", async () => {
    const { code, text } = await help(["--help"]);
    expect(code).toBe(0);
    expect(text).toMatch(/^usage: omega gaia run --tasks <tasks\.json>/);
    expect(text).toContain('{"id": string, "question": string, "gold": string, "level"?: number}');
    expect(text).toMatch(/Gemini Flash[\s\S]*GPT-5\.5[\s\S]*Claude Opus/);
    for (const variable of ["OMEGA_VERTEX_SA", "GOOGLE_CLOUD_PROJECT", "GOOGLE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) {
      expect(text).toContain(variable);
    }
    expect(text).toContain("the solver never sees");
    expect((await help(["help"])).text).toBe(text);
  });

  it("names the model ids resolveModelTiers defaults to, from the resolver's own constants", async () => {
    const { text } = await help(["--help"]);
    expect(text).toContain(`(${DEFAULT_GEMINI_FLASH_MODEL}; --gemini-model overrides)`);
    expect(text).toContain(`(openai:${DEFAULT_GPT_MODEL})`);
    expect(text).toContain(`(anthropic:${DEFAULT_OPUS_MODEL})`);
    const specs: string[] = [];
    resolveModelTiers({
      env: { GEMINI_API_KEY: "k", OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "k" },
      providerFactory: (spec) => {
        specs.push(spec);
        return {} as ModelProvider;
      }
    });
    expect(specs).toEqual([`gemini:${DEFAULT_GEMINI_FLASH_MODEL}`, `openai:${DEFAULT_GPT_MODEL}`, `anthropic:${DEFAULT_OPUS_MODEL}`]);
  });
});
