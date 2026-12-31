import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveChatBackend } from "./backend-resolution.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";
import { resolveTuiProviderRebind } from "./tui/provider-rebind.js";

const HOME = mkdtempSync(path.join(tmpdir(), "omega-model-id-sent-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
const FILE = path.join(HOME, "own.json");
writeFileSync(
  FILE,
  JSON.stringify({
    providers: [
      {
        id: "my-proxy",
        label: "My proxy",
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "MY_PROXY_KEY",
        defaultModel: "m-One",
        models: ["m-One", "Twin-A", "twin-a", "my-proxy/whole"],
      },
    ],
  }),
  { mode: 0o600 },
);

const ENV = {
  HOME,
  OMEGA_HOME: path.join(HOME, ".omega"),
  OMEGA_PROVIDERS_FILE: FILE,
  MY_PROXY_KEY: "test",
  OPENAI_API_KEY: "test",
  GROQ_API_KEY: "test",
  DEEPSEEK_API_KEY: "test",
  OPENROUTER_API_KEY: "test",
} as NodeJS.ProcessEnv;

/** Runs `bind` with a network that only notes the model of each request, asks the provider once, and gives that model. */
async function modelSent(
  bind: (io: { env: NodeJS.ProcessEnv; fetch: typeof fetch }) => Promise<unknown>,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  let sent: string | undefined;
  const fetchOnce = (async (_url: unknown, init?: { body?: unknown }) => {
    if (init?.body !== undefined) sent = (JSON.parse(String(init.body)) as { model: string }).model;
    return new Response("{}", { status: 400 });
  }) as unknown as typeof fetch;
  const real = globalThis.fetch;
  globalThis.fetch = fetchOnce;
  try {
    const bound = (await bind({ env, fetch: fetchOnce })) as {
      ok: boolean;
      provider: { id: string; generate(request: unknown): Promise<unknown> };
    };
    expect(bound).toMatchObject({ ok: true });
    await bound.provider
      .generate({
        agent: { id: "a", name: "a", model: bound.provider.id, instructions: "" },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      })
      .catch(() => undefined);
  } finally {
    globalThis.fetch = real;
  }
  return sent;
}

const started = (args: readonly string[], env: NodeJS.ProcessEnv = {}, config = {}) =>
  modelSent((io) => resolveChatBackend(io, args, { config }), { ...ENV, ...env });

describe("the model name a chat sends", () => {
  it.each([
    [["--backend", "openai", "--model", "GPT-6.3-ASTRA"], "gpt-6.3-astra"],
    [["--backend", "openai", "--model", "openai/GPT-6.3-ASTRA"], "gpt-6.3-astra"],
    [["--backend", "openai", "--model", "openai:Gpt-6.3-Astra"], "gpt-6.3-astra"],
    [["--model", "openai/GPT-6.3-ASTRA"], "gpt-6.3-astra"],
    [["--backend", "openrouter", "--model", "OPENAI/GPT-5-MINI"], "openai/gpt-5-mini"],
    [["--backend", "my-proxy", "--model", "M-ONE"], "m-One"],
  ])("%j goes out in the provider's spelling", async (args, id) => {
    expect(await started(args)).toBe(id);
  });

  it.each([
    [["--backend", "openai", "--model", "My-New-Model"], "My-New-Model"],
    [["--backend", "deepseek", "--model", "deepseek/New-One"], "New-One"],
    [["--backend", "groq", "--model", "groq/openai/gpt-oss-120b"], "openai/gpt-oss-120b"],
    [["--backend", "my-proxy", "--model", "Twin-A"], "Twin-A"],
    [["--backend", "my-proxy", "--model", "TWIN-A"], "TWIN-A"],
  ])("%j keeps the capitals", async (args, id) => {
    expect(await started(args)).toBe(id);
  });

  it("reads the environment's model the same, and leaves a server of the person's own the name as typed", async () => {
    expect(await started(["--backend", "openai"], { OMEGA_OPENAI_MODEL: "GPT-6.3-ASTRA" })).toBe(
      "gpt-6.3-astra",
    );
    expect(
      await started(["--backend", "openai", "--model", "GPT-6.3-ASTRA"], {
        OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
      }),
    ).toBe("GPT-6.3-ASTRA");
  });

  it("takes the name of the person's own provider off the model", async () => {
    const at = (model: string) => ["--backend", "my-proxy", "--model", model];
    expect(await started(at("my-proxy/m-One"))).toBe("m-One");
    expect(await started(at("my-proxy:m-One"))).toBe("m-One");
    expect(await started(at("My-Proxy/M-ONE"))).toBe("m-One");
    expect(await started(at("my-proxy/unlisted"))).toBe("unlisted");
    expect(await started(at("openai/unlisted"))).toBe("openai/unlisted");
    expect(await started(at("my-proxy/whole"))).toBe("my-proxy/whole");
    // The pair a chat has saved was sent like this before.
    const saved = { backend: "my-proxy", model: "my-proxy/saved" };
    expect(await started(at("my-proxy/saved"), {}, saved)).toBe("my-proxy/saved");
  });

  it("is the same after /model", async () => {
    const switched = (vendor: string, model: string) =>
      modelSent(async (io) => {
        const bound = await resolveTuiProviderRebind({ vendor, model, ...io });
        return bound.ok ? { ok: true, provider: bound.rebind.provider } : bound;
      }, ENV);
    expect(await switched("openai", "GPT-6.3-ASTRA")).toBe("gpt-6.3-astra");
    expect(await switched("my-proxy", "M-ONE")).toBe("m-One");
    expect(await switched("openai", "My-New-Model")).toBe("My-New-Model");
  });

  it("is said once at the start when the capitals changed", async () => {
    const linesOf = async (args: readonly string[], env: NodeJS.ProcessEnv = {}) => {
      const lines: string[] = [];
      const start = await resolveChatStartupRuntime(
        args,
        { env: { ...ENV, ...env }, workspace: HOME },
        { onNotice: (line) => lines.push(line) },
      );
      expect(start).toMatchObject({ ok: true });
      return lines.filter((line) => line.includes("spells this model"));
    };
    expect(await linesOf(["--backend", "openai", "--model", "GPT-6.3-ASTRA"])).toHaveLength(1);
    expect(
      await linesOf(["--backend", "openai"], { OMEGA_OPENAI_MODEL: "GPT-6.3-ASTRA" }),
    ).toHaveLength(1);
    expect(await linesOf(["--backend", "openai", "--model", "gpt-6.3-astra"])).toHaveLength(0);
  });
});
