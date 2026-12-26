import type { ModelProvider, ModelRequest, ModelStreamEvent } from "@omega/core";
import { isModelTransportFinal, ModelStreamStalledError } from "@omega/core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCustomProviderBackend } from "../chat/custom-providers/resolve.js";
import { describeLiveActivity } from "../chat/tui/live-activity.js";
import { resolveModelSelection } from "../providers/resolve-selection.js";
import { resolveConnectBackend } from "./backend.js";
import { localModelWait } from "./local-model-wait.js";
import {
  localServerCallOptions,
  withLocalServerPatience,
  type LocalServerPatienceOptions,
} from "./local-server-patience.js";
import { withOllamaContextWindow } from "./ollama-context.js";

const MINUTE = 60_000;
const OLLAMA = { vendor: "ollama", model: "small", baseUrl: "http://localhost:11434/v1" } as const;
const OWN = { model: "small", baseUrl: "http://127.0.0.1:4010/v1" } as const;
const request = { messages: [{ role: "user", content: "hello" }] } as unknown as ModelRequest;
const delta = (content: string): ModelStreamEvent =>
  ({ kind: "model.stream.delta", content }) as unknown as ModelStreamEvent;

/** A provider whose stream says each text after its wait, and ends early only when its signal does. */
function speaking(...parts: readonly (readonly [afterMs: number, text: string])[]): ModelProvider {
  const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), {
        once: true,
      });
    });
  return {
    id: "small",
    async generate(input: ModelRequest) {
      for (const [ms] of parts) await pause(ms, input.signal);
      return { content: parts.map(([, text]) => text).join("") };
    },
    async *stream(input: ModelRequest) {
      for (const [ms, text] of parts) {
        await pause(ms, input.signal);
        yield delta(text);
      }
    },
  } as unknown as ModelProvider;
}

const answering = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));
const refusing = () =>
  vi.fn(async () => {
    throw new TypeError("fetch failed");
  });

async function read(provider: ModelProvider, signal?: AbortSignal): Promise<string> {
  let text = "";
  for await (const event of provider.stream!({
    ...request,
    ...(signal !== undefined ? { signal } : {}),
  }))
    text += (event as { content?: string }).content ?? "";
  return text;
}

/** The end of `work`, watched from the start so that a failure is never unhandled. */
const outcome = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    (value) => value,
    (error: unknown) => error,
  );

/** What core reads of a provider: its own fields. */
const declared = (provider: object): readonly string[] =>
  Object.keys(provider)
    .filter((key) => key !== "generate" && key !== "stream")
    .sort();

it("a server with this time still declares what it declared, so a chat's requests stay the same", () => {
  const limits = { contextTokens: { value: 16_384, source: "probe" } } as const;
  const inner = Object.assign(speaking(), { supports: ["text"], keepsTurnHints: true, limits });
  const patient = withLocalServerPatience(inner, OWN);
  expect(patient).not.toBe(inner);
  expect(declared(patient)).toEqual(["id", "keepsTurnHints", "limits", "supports"]);
  expect((patient as { limits?: unknown }).limits).toBe(limits);
});

describe("a local server's time", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const name of ["TOTAL_TIMEOUT_MS", "FIRST_BYTE_TIMEOUT_MS", "STREAM_IDLE_TIMEOUT_MS"])
      vi.stubEnv(`OMEGA_MODEL_${name}`, undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("waits 50 minutes for a first answer while the server answers questions, and says that the model is loading", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request) =>
        new Response(
          JSON.stringify({
            models: Date.now() - start < 20 * MINUTE ? [] : [{ name: "small:latest" }],
          }),
        ),
    );
    const start = Date.now();
    const answer = outcome(
      read(
        withLocalServerPatience(speaking([50 * MINUTE, "hi"]), {
          ...OLLAMA,
          fetch: fetch as never,
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(9_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(localModelWait("small")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(String(fetch.mock.calls[0]?.[0])).toBe("http://localhost:11434/api/ps");
    expect(localModelWait("small")).toBe("the server is loading the model");
    expect(localModelWait("another")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(25 * MINUTE);
    expect(localModelWait("small")).toBe("the local model is reading the chat");
    await vi.advanceTimersByTimeAsync(25 * MINUTE);
    expect(await answer).toBe("hi");
    expect(localModelWait("small")).toBeUndefined();
  });

  it("says that the model is loading while Ollama loads it again with a larger window", async () => {
    let loadedAgain = false;
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/show")
        return Response.json({
          capabilities: ["tools"],
          model_info: { "qwen3.context_length": 40_960 },
        });
      if (path === "/api/ps")
        return Response.json({
          models: [{ name: "again", context_length: loadedAgain ? 32_768 : 4_096 }],
        });
      await new Promise((resolve, reject) => {
        setTimeout(resolve, 20 * MINUTE);
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
      loadedAgain = true;
      return Response.json({ done: true, message: { role: "assistant", content: "hi" } });
    });
    const options = { ...OLLAMA, model: "again", fetch: fetch as never };
    const provider = withLocalServerPatience(
      withOllamaContextWindow(speaking([0, "hi"]), {
        ...options,
        ...localServerCallOptions(options),
      }),
      options,
    );
    const long = [{ role: "user", content: "x".repeat(9_000) }];
    const call = outcome(provider.generate({ ...request, messages: long } as ModelRequest));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toContain("/api/ps");
    expect(localModelWait("again")).toBe("the server is loading the model");
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    expect(loadedAgain).toBe(true);
    expect(localModelWait("again")).toBe("the local model is reading the chat");
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    await call;
  });

  it("asks another own server for its models, takes any answer as a sign of life, and reads 503 as loading", async () => {
    const fetch = answering({ error: "Loading model" }, 503);
    const answer = outcome(
      read(
        withLocalServerPatience(speaking([20 * MINUTE, "hi"]), {
          ...OWN,
          apiKey: "local-key",
          fetch: fetch as never,
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(11_000);
    expect(fetch).toHaveBeenCalledWith(
      "http://127.0.0.1:4010/v1/models",
      expect.objectContaining({
        redirect: "manual",
        headers: expect.objectContaining({ authorization: "Bearer local-key" }),
      }),
    );
    expect(localModelWait("small")).toBe("the server is loading the model");
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(await answer).toBe("hi");
  });

  it.each([
    ["stream", 0],
    ["generate", 0],
    ["stream", 1],
  ] as const)(
    "gives a %s call whose server shows no life the 5 minutes it always had, and one more try (%i parts before)",
    async (kind, parts) => {
      const provider = withLocalServerPatience(
        speaking(...(parts === 1 ? [[1_000, "h"] as const] : []), [60 * MINUTE, "i"]),
        { ...OWN, fetch: refusing() as never },
      );
      const start = Date.now();
      let endedAt = 0;
      const end = outcome(kind === "stream" ? read(provider) : provider.generate(request)).finally(
        () => (endedAt = Date.now()),
      );
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      const error = (await end) as ModelStreamStalledError;
      expect(error).toBeInstanceOf(ModelStreamStalledError);
      expect(error.message).toContain(
        parts === 1 ? "OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS" : "OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS",
      );
      expect(endedAt - start).toBeGreaterThanOrEqual(5 * MINUTE);
      expect(endedAt - start).toBeLessThan(6 * MINUTE);
      expect(isModelTransportFinal(error)).toBe(false);
    },
  );

  it("stops after an hour of silence though the server answers, and does not start again", async () => {
    const end = outcome(
      read(
        withLocalServerPatience(speaking([300 * MINUTE, "hi"]), {
          ...OWN,
          fetch: answering({ data: [] }) as never,
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(59 * MINUTE);
    expect(localModelWait("small")).toBeDefined();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    const error = (await end) as Error;
    expect(error.message).toContain("within 3600 s");
    expect(isModelTransportFinal(error)).toBe(true);
    expect(localModelWait("small")).toBeUndefined();
  });

  it("stops at once when the person does", async () => {
    const stop = new AbortController();
    const end = outcome(
      read(
        withLocalServerPatience(speaking([60 * MINUTE, "hi"]), {
          ...OLLAMA,
          fetch: answering({ models: [] }) as never,
        }),
        stop.signal,
      ),
    );
    await vi.advanceTimersByTimeAsync(7 * MINUTE);
    stop.abort(new DOMException("stopped", "AbortError"));
    expect(await end).toMatchObject({ name: "AbortError", message: "stopped" });
    expect(localModelWait("small")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the exact meaning of a limit the person set", async () => {
    vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", String(90 * MINUTE));
    expect(localServerCallOptions(OWN)).not.toHaveProperty("firstByteTimeoutMs");
    expect(localServerCallOptions(OWN)).toMatchObject({
      timeoutMs: 0,
      totalTimeoutMs: 0,
      streamIdleTimeoutMs: 0,
    });
    const answer = outcome(
      read(
        withLocalServerPatience(speaking([80 * MINUTE, "hi"]), {
          ...OWN,
          fetch: refusing() as never,
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(80 * MINUTE);
    expect(await answer).toBe("hi");
    const set: LocalServerPatienceOptions = {
      ...OWN,
      totalTimeoutMs: 5_000,
      firstByteTimeoutMs: 1_000,
      streamIdleTimeoutMs: 2_000,
    };
    const kept = localServerCallOptions(set);
    for (const name of ["totalTimeoutMs", "firstByteTimeoutMs", "streamIdleTimeoutMs"])
      expect(kept).not.toHaveProperty(name);
    // The chat's own default of 10 minutes is nobody's choice.
    expect(localServerCallOptions({ ...OWN, totalTimeoutMs: 600_000 })).toMatchObject({
      totalTimeoutMs: 0,
    });
  });

  it("a word or a number without end is no limit", () => {
    for (const value of ["Infinity", "abc", " "]) {
      vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", value);
      expect(localServerCallOptions(OWN)).toMatchObject({ firstByteTimeoutMs: 0 });
    }
    vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", "0");
    expect(localServerCallOptions(OWN)).not.toHaveProperty("firstByteTimeoutMs");
  });

  it("ends a call that is not streamed on a dead server, also with a first-byte limit, which only a stream has", async () => {
    vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", "1000");
    const dead = withLocalServerPatience(speaking([90 * MINUTE, "late"]), {
      ...OWN,
      fetch: refusing() as never,
    });
    const answer = outcome(dead.generate(request));
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(await Promise.race([answer, Promise.resolve("still waiting")])).toBeInstanceOf(
      ModelStreamStalledError,
    );
  });

  it("leaves no request open behind a call that ended with an error", async () => {
    let sent: AbortSignal | undefined;
    const failing = {
      id: "small",
      async *stream(input: ModelRequest) {
        sent = input.signal;
        throw new Error("first byte");
      },
    } as unknown as ModelProvider;
    expect(await outcome(read(withLocalServerPatience(failing, OWN)))).toMatchObject({
      message: "first byte",
    });
    expect(sent?.aborted).toBe(true);
  });

  it("leaves a provider on the internet alone", () => {
    const provider = speaking([1, "hi"]);
    for (const cloud of [
      { model: "m", baseUrl: "https://api.example.com/v1" },
      { vendor: "ollama", model: "m", baseUrl: "https://ollama.com/v1" },
    ]) {
      expect(withLocalServerPatience(provider, cloud)).toBe(provider);
      // No limit is changed; that it is Ollama is said at any address.
      const kind = cloud.vendor === "ollama" ? { ollama: true } : {};
      expect(localServerCallOptions(cloud)).toEqual(kind);
    }
  });

  it("the busy line names the work of the local server and does not call it stalled", () => {
    const line = {
      now: 90_000,
      busySince: 0,
      lastDataAt: 0,
      statusLabel: "thinking",
      labelSince: 0,
      tools: [],
      answerStreaming: false,
      outputChars: 0,
    };
    const loading = describeLiveActivity({
      ...line,
      waitingFor: "the server is loading the model",
    });
    expect(loading).toMatchObject({
      tone: "quiet",
      phase: "the server is loading the model",
      hint: "esc to interrupt",
    });
    expect(loading.notice).toBeUndefined();
    expect(describeLiveActivity(line)).toMatchObject({
      tone: "stalled",
      phase: "waiting for provider",
    });
  });
});

describe("a chat on a local server gets that time", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "omega-patience-"));
  beforeEach(() => {
    vi.useFakeTimers();
    for (const name of ["TOTAL_TIMEOUT_MS", "FIRST_BYTE_TIMEOUT_MS", "STREAM_IDLE_TIMEOUT_MS"])
      vi.stubEnv(`OMEGA_MODEL_${name}`, undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  /** A server on this computer whose model answers after `ms`; every other question it answers at once. */
  const slowServer = (ms: number): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const chat = /\/api\/chat$|\/chat\/completions$/u.test(url);
      if (!chat) {
        const body = url.endsWith("/api/ps")
          ? { models: [{ name: "m", context_length: 32_768 }] }
          : url.endsWith("/api/show")
            ? { model_info: { "x.context_length": 40_960 } }
            : url.endsWith("/api/tags")
              ? { models: [{ name: "m" }] }
              : { data: [{ id: "m" }], done: true };
        return new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      }
      await new Promise<void>((resolve, reject) => {
        setTimeout(resolve, ms);
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
      return url.endsWith("/api/chat")
        ? new Response(
            `${JSON.stringify({ message: { role: "assistant", content: "hi" }, done: false })}\n${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}\n`,
            { headers: { "content-type": "application/x-ndjson" } },
          )
        : new Response(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
    }) as typeof fetch;

  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    OMEGA_HOME: path.join(scratch, "home"),
    HOME: scratch,
    ...extra,
  });
  const totalTimeoutMs = 600_000; // what the chat passes when nobody set a limit
  const routes: Record<
    string,
    (
      fetch: typeof globalThis.fetch,
    ) => Promise<{ readonly ok: boolean; readonly provider?: ModelProvider }>
  > = {
    "--backend ollama": (fetch) =>
      resolveConnectBackend({
        vendor: "ollama",
        model: "m",
        env: env({ OLLAMA_HOST: "http://127.0.0.1:9" }),
        fetch,
        totalTimeoutMs,
      }),
    "--backend lmstudio": (fetch) =>
      resolveConnectBackend({ vendor: "lmstudio", model: "m", env: env(), fetch, totalTimeoutMs }),
    "--model ollama/<model>": (fetch) =>
      resolveModelSelection({
        selection: { ref: { providerId: "ollama", endpointId: "api", modelId: "m" } },
        env: env({ OLLAMA_HOST: "http://127.0.0.1:9" }),
        fetch,
      }),
    "an endpoint the person added": (fetch) => {
      const file = path.join(scratch, "providers.json");
      writeFileSync(
        file,
        JSON.stringify({
          providers: [
            {
              id: "mine",
              label: "Mine",
              kind: "openai-compatible",
              baseUrl: "http://127.0.0.1:9/v1",
              apiKeyEnv: "MINE_KEY",
              defaultModel: "m",
              models: ["m"],
            },
          ],
        }),
      );
      return resolveCustomProviderBackend({
        vendor: "mine",
        env: env({ OMEGA_PROVIDERS_FILE: file, MINE_KEY: "k" }),
        fetch,
        totalTimeoutMs,
      });
    },
  };
  it.each(Object.keys(routes))("%s: an answer after 20 minutes arrives", async (name) => {
    const result = await routes[name]!(slowServer(20 * MINUTE));
    if (result.provider === undefined) throw new Error(JSON.stringify(result));
    const answer = outcome(read(result.provider));
    await vi.advanceTimersByTimeAsync(21 * MINUTE);
    expect(await answer).toBe("hi");
  });
});
