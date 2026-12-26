import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createCohereEmbedder } from "./cohere-embedder.js";
import { withAddressMasked, withAddressMaskedInErrors } from "./model-address-mask.js";
import { createModelHttpFetch, globalModelFetch } from "./model-http-fetch.js";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
} from "./models.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";
import { createOmegaOpenAISpeechProvider } from "./speech.js";
import { createVoyageEmbedder } from "./voyage-embedder.js";

async function failure(send: Promise<unknown>): Promise<Error & { cause?: unknown }> {
  try {
    await send;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure");
}

/** Every text an error carries, its stack, causes and own fields included. */
function allText(error: unknown): string {
  const parts: string[] = [];
  for (let current = error; current instanceof Error; current = current.cause) {
    parts.push(
      current.message,
      current.stack ?? "",
      JSON.stringify(current),
      ...Object.values(current).map(String),
    );
  }
  return parts.join("\n");
}

describe("the address in a failed model request", () => {
  it.each([
    ["name:hidden-word", "Request cannot be constructed from a URL that includes credentials: "],
    ["name:at@hidden-word", "Request cannot be constructed from a URL that includes credentials: "],
    [
      "name:comma,hidden-word",
      "Request cannot be constructed from a URL that includes credentials: ",
    ],
    [":hidden-word", "Request cannot be constructed from a URL that includes credentials: "],
    ["hidden-word", "Request cannot be constructed from a URL that includes credentials: "],
    ["name:slash/hidden-word", "Failed to parse URL from "],
    ["name:hash#hidden-word", "Failed to parse URL from "],
  ])("shows no name or password for %s", async (userinfo, words) => {
    const error = await failure(
      globalModelFetch()(`http://${userinfo}@127.0.0.1:9/v1/chat/completions`, {
        method: "POST",
        body: "{}",
      }),
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(`${words}http://[redacted]@127.0.0.1:9/v1/chat/completions`);
    expect(allText(error)).not.toContain("hidden-word");
  });

  it("leaves a refused connection exactly `fetch failed`", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const error = await failure(
      globalModelFetch()(`http://127.0.0.1:${port}/v1`, { method: "POST", body: "{}" }),
    );
    expect(error.message).toBe("fetch failed");
    expect((error.cause as { code?: string }).code).toBe("ECONNREFUSED");
  });

  it("passes the same error on, and keeps an address whose only `@` is in its path", async () => {
    const address = "http://host.example/v1/models/m@001";
    const thrown = new Error(`no answer from ${address}`);
    expect(await failure(withAddressMasked(address, () => Promise.reject(thrown)))).toBe(thrown);
    expect(thrown.message).toBe(`no answer from ${address}`);
  });

  it("keeps it out of the `input` field of the error of Omega's own transport", async () => {
    const error = await failure(
      createModelHttpFetch()("https://name:slash/hidden-word@host.example/v1", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(error).toMatchObject({
      message: "Invalid URL",
      code: "ERR_INVALID_URL",
      input: "https://[redacted]@host.example/v1",
    });
    expect(allText(error)).not.toContain("hidden-word");
  });

  it.each([
    " http://name:hidden-word@host.example/v1",
    "HTTP:\\\\name:hidden-word@host.example/v1",
    "http:name:hidden-word@host.example/v1",
    "ht\ttp://name:hidden-word@host.example/v1",
  ])("reads an address written in an unusual way: %j", async (address) => {
    const error = await failure(globalModelFetch()(address, { method: "POST", body: "{}" }));
    expect(error.message).toContain("[redacted]@host.example/v1");
    expect(allText(error)).not.toContain("hidden-word");
  });
});

describe("a fetch the caller passes in", () => {
  class SendError extends Error {
    readonly code = "E_SEND";
    constructor(
      message: string,
      readonly url: string,
      options?: ErrorOptions,
    ) {
      super(message, options);
      this.name = "SendError";
    }
  }
  const base = "http://name:at@hidden-word@host.example/v1";
  const thrown = () =>
    new SendError(`no answer from ${base}`, `${base}/x`, {
      cause: new Error(`refused: ${new URL(base).href}`),
    });

  it("gives a copy without the name and password, and leaves the caller's error as it was", async () => {
    const own = thrown();
    const error = await failure(withAddressMaskedInErrors(() => Promise.reject(own))(`${base}/x`));
    expect(error).not.toBe(own);
    expect(error).toBeInstanceOf(SendError);
    expect(error).toMatchObject({
      name: "SendError",
      code: "E_SEND",
      message: "no answer from http://[redacted]@host.example/v1",
      url: "http://[redacted]@host.example/v1/x",
    });
    expect((error.cause as Error).message).toBe("refused: http://[redacted]@host.example/v1");
    expect(allText(error)).not.toMatch(/hidden-word|name:/);
    expect(own.message).toBe(`no answer from ${base}`);
    expect(own.url).toBe(`${base}/x`);
  });

  it("passes any other error, and an abort, on as the same object", async () => {
    for (const own of [
      new SendError("fetch failed", "", { cause: new Error("connect ECONNREFUSED 127.0.0.1:9") }),
      new DOMException("stopped", "AbortError"),
    ]) {
      expect(await failure(withAddressMaskedInErrors(() => Promise.reject(own))(`${base}/x`))).toBe(
        own,
      );
    }
  });

  it("passes an error on as it is when a field of it cannot be read", async () => {
    const own = Object.defineProperty(new Error("closed"), "message", {
      get() {
        throw new Error("unreadable");
      },
    });
    expect(await failure(withAddressMaskedInErrors(() => Promise.reject(own))(`${base}/x`))).toBe(
      own,
    );
    expect(await failure(withAddressMasked(`${base}/x`, () => Promise.reject(own)))).toBe(own);
  });

  const messages = [{ role: "user" as const, content: "hi" }];
  const fetchOf = () =>
    (async () => {
      throw thrown();
    }) as unknown as typeof fetch;
  it.each([
    [
      "chat completions",
      () =>
        new ChatCompletionsCompatibleProvider({
          id: "m",
          model: "m",
          baseUrl: base,
          fetch: fetchOf(),
        }).generate({ model: "m", messages }),
    ],
    [
      "chat completions, with no time limit",
      () =>
        new ChatCompletionsCompatibleProvider({
          id: "m",
          model: "m",
          baseUrl: base,
          fetch: fetchOf(),
          timeoutMs: 0,
          firstByteTimeoutMs: 0,
          streamIdleTimeoutMs: 0,
        }).generate({ model: "m", messages }),
    ],
    [
      "anthropic",
      () =>
        new AnthropicMessagesProvider({
          id: "m",
          model: "m",
          token: () => "test-key",
          baseUrl: base,
          fetch: fetchOf(),
        }).generate({ model: "m", messages }),
    ],
  ])("%s", async (_name, call) => {
    const text = allText(await failure(call()));
    expect(text).toContain("[redacted]@host.example");
    expect(text).not.toContain("hidden-word");
  });
});

class PrivateFieldsError extends Error {
  readonly #status = 503;
  get status(): number {
    return this.#status;
  }
  get url(): string {
    return this.message;
  }
}

describe("a failed request is sent again when its error quotes the address", () => {
  const address = "http://name:hidden-word@host.example/v1";
  it.each<[string, (url: string) => Error]>([
    [
      "a refused connection",
      (url) =>
        Object.assign(new Error(`request to ${url} failed`), {
          code: "ECONNREFUSED",
          syscall: "connect",
        }),
    ],
    [
      "a closed socket",
      (url) => Object.assign(new Error(`request to ${url} failed`), { code: "ECONNRESET" }),
    ],
    [
      "a closed socket as the cause",
      (url) =>
        new TypeError("fetch failed", {
          cause: Object.assign(new Error(`socket ${url}`), { code: "ECONNRESET" }),
        }),
    ],
    ["a status behind a private field", (url) => new PrivateFieldsError(`failed ${url}`)],
  ])("%s", async (_name, make) => {
    for (const timeoutMs of [undefined, 0]) {
      const calls = { quoted: 0, plain: 0 };
      const errors: Error[] = [];
      for (const kind of ["quoted", "plain"] as const) {
        const provider = createRetryingModelProvider(
          new ChatCompletionsCompatibleProvider({
            id: "m",
            model: "m",
            apiKey: "test-key",
            baseUrl: address,
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
            fetch: (async (input: unknown) => {
              calls[kind] += 1;
              throw make(kind === "quoted" ? String(input) : "the server");
            }) as typeof fetch,
          }),
          {
            maxRetries: 3,
            sleep: async () => {},
            resendStreamCutBeforeOutput: true,
            resendGatewayErrorStatus: true,
            connectionBackoff: {},
          },
        );
        errors.push(
          await failure(
            provider.generate({ model: "m", messages: [{ role: "user", content: "hi" }] }),
          ),
        );
      }
      expect(calls).toEqual({ quoted: 4, plain: 4 });
      expect(allText(errors[0])).not.toContain("hidden-word");
      expect(allText(errors[0])).toContain("[redacted]@host.example");
    }
  });

  it("a getter that reads a private field gives its value, masked", async () => {
    const error = await failure(
      withAddressMaskedInErrors(async (input) => {
        throw new PrivateFieldsError(`failed ${String(input)}`);
      })(address),
    );
    expect(error).toBeInstanceOf(PrivateFieldsError);
    expect(Reflect.get(error, "status")).toBe(503);
    expect(Reflect.get(error, "url")).toBe("failed http://[redacted]@host.example/v1");
  });
});

it("the poll of a background response shows no password", async () => {
  const address = "http://name:hidden-word@host.example/v1";
  let calls = 0;
  const provider = new StructuredResponsesProvider({
    id: "m",
    model: "m",
    apiKey: "test-key",
    baseUrl: address,
    background: true,
    backgroundPoll: { intervalMs: 1 },
    fetch: (async (input: unknown) => {
      calls += 1;
      if (calls > 1) throw new Error(`no answer from ${String(input)}`);
      return Response.json({ id: "resp_1", object: "response", status: "queued", output: [] });
    }) as typeof fetch,
  });
  const text = allText(
    await failure(provider.generate({ model: "m", messages: [{ role: "user", content: "hi" }] })),
  );
  expect(calls).toBeGreaterThan(1);
  expect(text).toContain("[redacted]@host.example");
  expect(text).not.toContain("hidden-word");
});

it("a speech provider shows no password", async () => {
  const provider = createOmegaOpenAISpeechProvider({
    apiKey: "test-key",
    baseUrl: "http://name:hidden-word@host.example/v1",
  });
  const text = allText(await failure(provider.synthesize({ text: "hi" })));
  expect(text).toContain("[redacted]@host.example");
  expect(text).not.toContain("hidden-word");
});

describe("an embedder", () => {
  const base = "http://name:hidden-word@host.example/v1";
  // An embedder answers with its fallback and hands the failure to `onFallback`.
  it.each([
    ["openai", createOpenAIEmbedder],
    ["cohere", createCohereEmbedder],
    ["voyage", createVoyageEmbedder],
  ])("%s shows no password", async (_name, create) => {
    const failures: string[] = [];
    const embedder = create({
      apiKey: "test-key",
      baseUrl: base,
      onFallback: (...args: unknown[]) =>
        void failures.push(
          ...args.map((arg) => (arg instanceof Error ? allText(arg) : String(arg))),
        ),
    });
    await embedder.embedBatch(["hi"]);
    expect(failures.join("\n")).toContain("[redacted]@host.example");
    expect(failures.join("\n")).not.toContain("hidden-word");
  });
});
