import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { createContextLedger } from "../chat/tui/context-ledger.js";
import { resolveModelSelection } from "../providers/resolve-selection.js";
import { resolveConnectBackend } from "./backend.js";
import { forgetLocalServerProbes } from "./local-server-probe.js";
import { servedContextWindowQuestion } from "./served-context-window.js";
import { OmegaConnectStore } from "./store.js";

/** An Ollama stand-in on 127.0.0.1: it loads a model with its own window unless a request names one, as Ollama does. */
interface OllamaState {
  serverWindow: number;
  longest: number;
  roomFor: number;
  parameters?: string;
  capabilities?: readonly string[];
  /** Set for a model Ollama runs in its cloud. */
  remote_model?: string;
  loaded?: number;
  /** Paths that take a request and never answer it. */
  silent?: readonly string[];
  /** How long each load takes. */
  loadMs?: number;
  readonly asked: string[];
  readonly chats: Record<string, unknown>[];
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  forgetLocalServerProbes();
  for (const close of cleanup.splice(0)) await close();
});

async function ollama(
  state: Partial<OllamaState>,
  limits: { readonly firstByteTimeoutMs?: number; readonly totalTimeoutMs?: number } = {},
): Promise<{
  readonly state: OllamaState;
  readonly host: string;
  readonly provider: () => Promise<ModelProvider>;
  /** The same model as `--model ollama/<model>` picks it. */
  readonly selected: () => Promise<ModelProvider>;
}> {
  const full: OllamaState = {
    serverWindow: 4096,
    longest: 131_072,
    roomFor: 1_000_000,
    asked: [],
    chats: [],
    ...state,
  };
  const server: Server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const body = (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
    const window = (body.options as { num_ctx?: number } | undefined)?.num_ctx;
    full.asked.push(`${request.url}${window !== undefined ? ` ${window}` : ""}`);
    if (full.silent?.includes(request.url ?? "") === true) return;
    const reply = (value: unknown, status = 200): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const load = (): boolean => {
      if ((window ?? full.serverWindow) > full.roomFor) return false;
      full.loaded = window ?? full.serverWindow;
      return true;
    };
    switch (request.url) {
      case "/api/tags":
        return reply({
          models: [
            { name: "talker:1b", capabilities: ["completion"] },
            { name: "worker:3b", capabilities: ["completion", "tools"] },
          ],
        });
      case "/api/show":
        return reply({
          capabilities: full.capabilities ?? ["completion", "tools"],
          ...(full.parameters !== undefined ? { parameters: full.parameters } : {}),
          ...(full.remote_model !== undefined ? { remote_model: full.remote_model } : {}),
          model_info: { "llama.context_length": full.longest },
        });
      case "/api/ps":
        return reply({
          models:
            full.loaded === undefined ? [] : [{ name: "worker:3b", context_length: full.loaded }],
        });
      case "/api/generate":
        await sleep(full.loadMs ?? 0);
        return load()
          ? reply({ done: true })
          : reply({ error: "model requires more system memory" }, 500);
      case "/api/chat":
        load();
        full.chats.push(body);
        return reply({
          message: { role: "assistant", content: `native ${full.loaded}` },
          done: true,
          prompt_eval_count: 1,
          eval_count: 1,
        });
      case "/v1/chat/completions":
        load();
        full.chats.push(body);
        if (body.stream === true) {
          const chunk = { index: 0, delta: { content: `compatible ${full.loaded}` } };
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            `data: ${JSON.stringify({ choices: [{ ...chunk, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          );
          return;
        }
        return reply({
          choices: [
            {
              message: { role: "assistant", content: `compatible ${full.loaded}` },
              finish_reason: "stop",
            },
          ],
        });
      default:
        return reply({}, 404);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "omega-ollama-context-"));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
    () => rmSync(dir, { recursive: true, force: true }),
  );
  const env = {
    OLLAMA_HOST: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    OMEGA_HOME: dir,
  };
  return {
    state: full,
    host: env.OLLAMA_HOST,
    provider: async () => {
      const resolved = await resolveConnectBackend({
        vendor: "ollama",
        model: "worker:3b",
        store: new OmegaConnectStore({ dir }),
        env,
        ...limits,
      });
      if (!resolved.ok) throw new Error(resolved.reason);
      return resolved.provider;
    },
    selected: async () => {
      const resolved = await resolveModelSelection({
        selection: { ref: { providerId: "ollama", endpointId: "api", modelId: "worker:3b" } },
        env,
      });
      if (!resolved.ok) throw new Error(JSON.stringify(resolved));
      return resolved.provider;
    },
  };
}

const hello = (more: Partial<ModelRequest> = {}): ModelRequest =>
  ({
    messages: [{ role: "user", content: "read this ".repeat(900) }],
    tools: [
      {
        name: "file_read",
        description: "Reads a file.",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    ...more,
  }) as ModelRequest;

describe("the window a chat gets on an Ollama server", () => {
  it("asks for 32,768 tokens when the server loads the model with 4,096, and looks only once", async () => {
    const { state, provider } = await ollama({});
    const model = await provider();
    expect((await model.generate(hello())).content).toBe("native 32768");
    expect((await model.generate(hello())).content).toBe("native 32768");
    expect(state.asked).toEqual([
      "/api/show",
      "/api/ps",
      "/api/generate",
      "/api/ps",
      "/api/generate 32768",
      "/api/chat 32768",
      "/api/chat 32768",
    ]);
    expect(model.id).toBe("worker:3b");
  });

  it("never asks for more than the model has, and takes half when the computer has no room", async () => {
    const small = await ollama({ longest: 8192 });
    expect((await (await small.provider()).generate(hello())).content).toBe("native 8192");
    const tight = await ollama({ roomFor: 20_000 });
    expect((await (await tight.provider()).generate(hello())).content).toBe("native 16384");
    const full = await ollama({ roomFor: 4096 });
    expect((await (await full.provider()).generate(hello())).content).toBe("compatible 4096");
  });

  it("keeps the window another Omega loaded, so the model is not loaded again", async () => {
    const { state, provider } = await ollama({ loaded: 32_768 });
    expect((await (await provider()).generate(hello())).content).toBe("native 32768");
    expect(state.asked).toEqual(["/api/show", "/api/ps", "/api/chat 32768"]);
  });

  it.each([
    ["a server with enough room", { serverWindow: 65_536 }, "compatible 65536"],
    [
      "a window written in the Modelfile",
      { parameters: 'stop "x"\nnum_ctx                        4096', serverWindow: 4096 },
      "compatible 4096",
    ],
    ["an Ollama that does not say how long the model reads", { longest: 0 }, "compatible 4096"],
  ] as const)("leaves the request as it was for %s", async (_name, state, answer) => {
    const { provider } = await ollama(state);
    expect((await (await provider()).generate(hello())).content).toBe(answer);
  });

  it("asks nothing for a model without tools or a short request, and sends a forced tool call where it can be said", async () => {
    const talker = await ollama({ capabilities: ["completion"] });
    await (await talker.provider()).generate(hello());
    expect(talker.state.asked).toEqual(["/api/show", "/v1/chat/completions"]);
    const short = await ollama({});
    await (await short.provider()).generate(hello({ messages: [{ role: "user", content: "hi" }] }));
    expect(short.state.asked).toEqual(["/v1/chat/completions"]);
    const forced = await ollama({});
    await (await forced.provider()).generate(hello({ toolChoice: "required" }));
    expect(forced.state.asked).toEqual(["/v1/chat/completions"]);
  });
});

describe("the window the status line and a long chat are measured against", () => {
  const read = (model: ModelProvider): number | undefined => model.limits?.contextTokens?.value;
  /** What the server says now: the first read asks, the next one has the answer. */
  const asked = async (model: ModelProvider): Promise<number | undefined> => {
    read(model);
    await servedContextWindowQuestion(model.limits);
    return read(model);
  };

  it.each(["provider", "selected"] as const)(
    "is the one chat asks for, not the 4,096 Ollama had loaded the model with (%s)",
    async (route) => {
      const { state, [route]: resolve } = await ollama({ loaded: 4096 });
      const model = await resolve();
      expect(await asked(model)).toBe(32_768);
      const ledger = createContextLedger();
      ledger.setModel("worker:3b", model);
      ledger.setCharCounts({ system: 12_000, pins: 0, history: 40, toolSchemas: 16_000 });
      expect(ledger.takeThresholdWarning()).toBeUndefined(); // no advice to start the server with more
      await model.generate(hello());
      expect(state.loaded).toBe(32_768);
      expect(read(model)).toBe(32_768);
    },
  );

  it.each(["provider", "selected"] as const)(
    "is the smaller one at once when the computer has no room for that (%s)",
    async (route) => {
      const model = await (await ollama({ loaded: 4096, roomFor: 20_000 }))[route]();
      expect(await asked(model)).toBe(32_768);
      await model.generate(hello());
      expect(read(model)).toBe(16_384);
      const full = await (await ollama({ loaded: 4096, roomFor: 4096 }))[route]();
      expect(await asked(full)).toBe(32_768);
      await full.generate(hello());
      expect(await asked(full)).toBe(4096);
    },
  );

  it("is the server's own where chat asks for none", async () => {
    for (const own of [{ capabilities: ["completion"] }, { parameters: "num_ctx 4096" }])
      expect(await asked(await (await ollama({ loaded: 4096, ...own })).provider())).toBe(4096);
    expect(await asked(await (await ollama({ loaded: 65_536 })).provider())).toBe(65_536);
    const large = await (await ollama({ serverWindow: 65_536 })).provider();
    expect(await asked(large)).toBe(32_768);
    await large.generate(hello());
    expect(await asked(large)).toBe(65_536);
    // Ollama's cloud: never loaded here, and not cut to what chat asks a computer for.
    const cloud = await (await ollama({ remote_model: "worker" })).provider();
    expect(await asked(cloud)).toBe(131_072);
  });
});

describe("a server that never answers the look-up", () => {
  const limits = { firstByteTimeoutMs: 2_000, totalTimeoutMs: 8_000 };
  const read = async (model: ModelProvider): Promise<string> => {
    let text = "";
    for await (const event of model.stream!(hello()))
      if (event.kind === "model.stream.completed") text = String(event.response?.content);
    return text;
  };
  const error = (work: Promise<unknown>): Promise<unknown> =>
    work.then(
      () => undefined,
      (reason: unknown) => reason,
    );

  it.each([
    ["streamed", read],
    ["whole", async (model: ModelProvider) => (await model.generate(hello())).content],
  ] as const)(
    "ends a %s call at its first-byte limit, and the next one goes the old way",
    async (_name, call) => {
      const { state, provider } = await ollama({ silent: ["/api/generate"] }, limits);
      const model = await provider();
      expect(await error(call(model))).toMatchObject({
        code: "MODEL_STREAM_STALLED",
        phase: "first-byte",
        afterMs: 2_000,
      });
      expect(state.asked).toEqual(["/api/show", "/api/ps", "/api/generate"]);
      expect(await call(model)).toBe("compatible 4096");
      expect(state.asked.slice(3)).toEqual(["/v1/chat/completions"]);
    },
  );

  it.each(["/api/show", "/api/ps"])(
    "asks %s for a short time only, then answers the old way",
    async (path) => {
      const { provider } = await ollama({ silent: [path] }, limits);
      expect(await read(await provider())).toBe("compatible 4096");
    },
  );

  it("counts the look-up into the total limit of the call", async () => {
    const slow = await ollama(
      { silent: ["/api/chat"], loadMs: 800 },
      { firstByteTimeoutMs: 20_000, totalTimeoutMs: 2_400 },
    );
    const started = performance.now();
    expect(await error((await slow.provider()).generate(hello()))).toMatchObject({
      name: "TimeoutError",
      message: expect.stringContaining("ran for 2400 ms (totalTimeoutMs"),
    });
    // Two loads took 1,600 of the 2,400 ms. With a full limit for the answer alone it would end after 4,000.
    expect(performance.now() - started).toBeLessThan(3_900);
    const short = await ollama({ silent: ["/api/generate"] }, { totalTimeoutMs: 200 });
    expect(await error(read(await short.provider()))).toMatchObject({ name: "TimeoutError" });
  });

  it("takes the limits of the environment when the caller sets none", async () => {
    vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", "2000");
    const first = await ollama({ silent: ["/api/generate"] });
    expect(await error(read(await first.provider()))).toMatchObject({ afterMs: 2_000 });
    vi.stubEnv("OMEGA_MODEL_TOTAL_TIMEOUT_MS", "200");
    const total = await ollama({ silent: ["/api/generate"] });
    expect(await error(read(await total.provider()))).toMatchObject({ name: "TimeoutError" });
  });

  it("looks again after a person stopped the first message", async () => {
    const { state, provider } = await ollama({ silent: ["/api/generate"] }, limits);
    const model = await provider();
    const stop = new AbortController();
    const stopped = error(model.generate(hello({ signal: stop.signal })));
    await vi.waitFor(() => expect(state.asked).toContain("/api/generate"));
    stop.abort();
    expect(await stopped).toMatchObject({ name: "AbortError" });
    state.silent = [];
    expect((await model.generate(hello())).content).toBe("native 32768");
  });
});

describe("the model a local server answers with when nobody named one", () => {
  it("is one the server has and that can use tools, not a name it may lack", async () => {
    const { state, host } = await ollama({});
    const env = {
      OLLAMA_HOST: "",
      OMEGA_HOME: mkdtempSync(join(tmpdir(), "omega-local-default-")),
    };
    cleanup.push(() => rmSync(env.OMEGA_HOME, { recursive: true, force: true }));
    const model = async (more: NodeJS.ProcessEnv, host: string): Promise<string | undefined> => {
      const resolved = await resolveConnectBackend({
        vendor: "ollama",
        store: new OmegaConnectStore({ dir: env.OMEGA_HOME }),
        env: { ...env, OLLAMA_HOST: host, ...more },
      });
      return resolved.ok ? resolved.model : undefined;
    };
    expect(await model({}, host)).toBe("worker:3b");
    expect(await model({ OMEGA_OLLAMA_MODEL: "talker:1b" }, host)).toBe("talker:1b");
    expect(await model({}, "127.0.0.1:9")).toBe("llama3.3");
    expect(state.asked).toEqual(["/api/tags"]);
  });
});
