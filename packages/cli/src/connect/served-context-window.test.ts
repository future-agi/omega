import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { modelContextWindow } from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveCustomProviderBackend } from "../chat/custom-providers/resolve.js";
import { createContextLedger, DEFAULT_CONTEXT_WINDOW } from "../chat/tui/context-ledger.js";
import { resolveModelSelection } from "../providers/resolve-selection.js";
import { resolveConnectBackend } from "./backend.js";
import { servedContextWindowQuestion, withServedContextWindow } from "./served-context-window.js";

/**
 * The window a local server really holds, read from a real HTTP server on 127.0.0.1 that answers as Ollama 0.40,
 * llama.cpp, vLLM and LM Studio do. Nothing else is called.
 */
let server: Server;
let base = "";
let answers: Record<string, unknown> = {};
let seen: IncomingMessage[] = [];
const scratch = mkdtempSync(path.join(tmpdir(), "omega-served-window-"));

beforeAll(async () => {
  server = createServer((request, response) => {
    seen.push(request);
    const answer = Object.hasOwn(answers, request.url ?? "")
      ? answers[request.url ?? ""]
      : undefined;
    request.resume();
    if (typeof answer === "string") response.writeHead(302, { location: answer });
    else
      response.writeHead(answer === undefined ? 404 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(typeof answer === "string" || answer === undefined ? {} : answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});
afterEach(() => {
  answers = {};
  seen = [];
});

/** Reads the window twice: the first read asks, the second has the answer. */
async function windowOf(
  limits: ReturnType<typeof withServedContextWindow>,
): Promise<number | undefined> {
  void limits?.contextTokens;
  await servedContextWindowQuestion(limits);
  return limits?.contextTokens?.value;
}

const OLLAMA_SHOW = { parameters: "", model_info: { "qwen3.context_length": 40_960 } };

describe("the window a local server states", () => {
  const cases: Record<string, readonly [Record<string, unknown>, number | undefined]> = {
    "llama.cpp, with the window it was started with": [
      {
        "/v1/models": {
          data: [{ id: "small.gguf", meta: { n_ctx_train: 131_072, n_ctx: 16_384 } }],
        },
      },
      16_384,
    ],
    "an older llama.cpp, in /props": [
      {
        "/v1/models": { data: [{ id: "m" }] },
        "/props": { default_generation_settings: { n_ctx: 8_192 } },
      },
      8_192,
    ],
    vLLM: [
      {
        "/v1/models": {
          data: [
            { id: "other", max_model_len: 4_096 },
            { id: "m", max_model_len: 12_288 },
          ],
        },
      },
      12_288,
    ],
    "LM Studio, for the model it loaded": [
      {
        "/v1/models": { data: [{ id: "m" }, { id: "o" }] },
        "/api/v0/models": {
          data: [
            { id: "o", loaded_context_length: 1 },
            { id: "m", max_context_length: 131_072, loaded_context_length: 10_000 },
          ],
        },
      },
      10_000,
    ],
    "Ollama, for the model it loaded": [
      {
        "/v1/models": { data: [{ id: "m" }] },
        "/api/ps": { models: [{ name: "m:latest", context_length: 4_096 }] },
        "/api/show": OLLAMA_SHOW,
      },
      4_096,
    ],
    // Omega asks for a window on `--backend ollama` only (ollama-context.test.ts).
    "Ollama, added as an endpoint, before it loads the model": [
      {
        "/v1/models": { data: [{ id: "m" }] },
        "/api/ps": { models: [] },
        "/api/show": OLLAMA_SHOW,
      },
      undefined,
    ],
    "Ollama with a window set in the Modelfile": [
      {
        "/api/ps": { models: [] },
        "/api/show": {
          ...OLLAMA_SHOW,
          parameters: 'stop  "x"\nnum_ctx                        8192',
        },
      },
      8_192,
    ],
    "a server that does not say": [
      { "/v1/models": { data: [{ id: "m", context_length: "many" }] } },
      undefined,
    ],
  };
  for (const [name, [given, expected]] of Object.entries(cases)) {
    it(name, async () => {
      answers = given;
      expect(
        await windowOf(withServedContextWindow(undefined, { model: "m", baseUrl: base })),
      ).toBe(expected);
    });
  }

  it("keeps what the person set, asks no hosted service, and sends the key and headers to its own address only", async () => {
    const own = { contextTokens: { value: 9_000, source: "user" as const } };
    expect(withServedContextWindow(own, { model: "m", baseUrl: base })).toBe(own);
    expect(
      withServedContextWindow(undefined, { model: "m", baseUrl: "https://api.example.org/v1" }),
    ).toBeUndefined();
    expect(
      withServedContextWindow(undefined, {
        model: "m",
        baseUrl: "https://ollama.com/v1",
        vendor: "ollama",
      }),
    ).toBeUndefined();

    const otherSeen: string[] = [];
    const other = createServer((request, response) => {
      otherSeen.push(request.url ?? "");
      response.end("{}");
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    answers = {
      "/v1/models": `http://127.0.0.1:${(other.address() as AddressInfo).port}/v1/models`,
      "/props": { default_generation_settings: { n_ctx: 8_192 } },
    };
    expect(
      await windowOf(
        withServedContextWindow(undefined, {
          model: "m",
          baseUrl: base,
          apiKey: "sk-test",
          headers: { "x-team": "a" },
        }),
      ),
    ).toBe(8_192);
    expect(seen[0]?.headers).toMatchObject({ authorization: "Bearer sk-test", "x-team": "a" });
    expect(otherSeen).toEqual([]);
    await new Promise<void>((resolve) => other.close(() => resolve()));

    seen = [];
    await windowOf(
      withServedContextWindow(undefined, { model: "m", baseUrl: base, apiKey: "local" }),
    );
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  it("asks again until the model is loaded, then seldom; a server that never says is asked three times", async () => {
    let time = 1;
    answers = { "/api/ps": { models: [] }, "/api/show": OLLAMA_SHOW };
    const limits = withServedContextWindow(
      {
        contextTokens: { value: 131_072, source: "catalog" },
        inputTokens: { value: 120_000, source: "catalog" },
      },
      { model: "m", baseUrl: base, vendor: "ollama", now: () => time },
    );
    expect(limits?.contextTokens?.value).toBe(131_072); // the first request does not wait
    expect(await servedContextWindowQuestion(limits)).toBe(true);
    expect([limits?.contextTokens, limits?.inputTokens]).toEqual([
      { value: 32_768, source: "probe" },
      undefined,
    ]);
    answers = { "/api/ps": { models: [{ name: "m", context_length: 65_536 }] } };
    expect(await windowOf(limits)).toBe(32_768);
    time += 5_000;
    expect(await windowOf(limits)).toBe(65_536);
    answers = {};
    time += 30_000;
    seen = [];
    expect(await windowOf(limits)).toBe(65_536);
    expect(seen).toEqual([]);
    time += 60_000;
    expect(await windowOf(limits)).toBe(65_536); // it did not answer this time

    seen = [];
    const silent = withServedContextWindow(undefined, {
      model: "m",
      baseUrl: base,
      now: () => time,
    });
    for (let i = 0; i < 5; i += 1) {
      await windowOf(silent);
      time += 5_000;
    }
    expect(seen.filter((request) => request.url === "/v1/models")).toHaveLength(3);
  });
});

it("a server that is still starting, or has not loaded the model, is asked until it can say", async () => {
  const notYet: readonly (() => Promise<Response>)[] = [
    async () => new Response('{"error":{"message":"Loading model"}}', { status: 503 }),
    async () => Promise.reject(new TypeError("fetch failed")),
    async () => Response.json({ data: [{ id: "m", state: "not-loaded" }] }), // LM Studio
  ];
  for (const answer of notYet) {
    let time = 1,
      ready = false;
    const limits = withServedContextWindow(undefined, {
      model: "m",
      baseUrl: base,
      now: () => time,
      fetch: async () =>
        ready ? Response.json({ data: [{ id: "m", meta: { n_ctx: 16_384 } }] }) : answer(),
    });
    for (let i = 0; i < 6; i += 1) {
      expect(await windowOf(limits)).toBeUndefined();
      time += 5_000;
    }
    ready = true;
    expect(await windowOf(limits)).toBe(16_384);
  }
});

describe("a chat on a local server measures against that window", () => {
  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    OMEGA_HOME: path.join(scratch, "home"),
    HOME: scratch,
    ...extra,
  });

  it("--backend ollama and --model ollama/<model>", async () => {
    answers = {
      "/api/tags": { models: [{ name: "m" }] },
      "/api/ps": { models: [{ name: "m", context_length: 4_096 }] },
    };
    const connect = await resolveConnectBackend({
      vendor: "ollama",
      env: env({ OLLAMA_HOST: base }),
      model: "m",
    });
    const selected = await resolveModelSelection({
      selection: { ref: { providerId: "ollama", endpointId: "api", modelId: "m" } },
      env: env({ OLLAMA_HOST: base }),
    });
    for (const result of [connect, selected]) {
      if (!result.ok) throw new Error(JSON.stringify(result));
      const ledger = createContextLedger();
      ledger.setModel("m", result.provider);
      expect(ledger.snapshot().max).toBe(DEFAULT_CONTEXT_WINDOW);
      await servedContextWindowQuestion(result.provider.limits);
      ledger.setModel("m", result.provider);
      expect(ledger.snapshot().max).toBe(4_096);
      expect(modelContextWindow(result.provider)).toMatchObject({ tokens: 4_096, source: "route" }); // what the runtime shortens a chat to
    }
  });

  it("an endpoint the person added", async () => {
    answers = { "/v1/models": { data: [{ id: "m", meta: { n_ctx: 16_384 } }] } };
    const file = path.join(scratch, "providers.json");
    writeFileSync(
      file,
      JSON.stringify({
        providers: [
          {
            id: "mine",
            label: "Mine",
            kind: "openai-compatible",
            baseUrl: base,
            apiKeyEnv: "MINE_KEY",
            defaultModel: "m",
            models: ["m"],
          },
        ],
      }),
    );
    const result = await resolveCustomProviderBackend({
      vendor: "mine",
      env: env({ OMEGA_PROVIDERS_FILE: file, MINE_KEY: "k" }),
    });
    if (!result.ok) throw new Error(result.reason);
    void result.provider.limits?.contextTokens;
    await servedContextWindowQuestion(result.provider.limits);
    expect(modelContextWindow(result.provider).tokens).toBe(16_384);
  });
});
