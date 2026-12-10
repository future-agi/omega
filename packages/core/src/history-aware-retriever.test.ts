import { describe, expect, it, vi } from "vitest";
import { EchoModelProvider } from "./models.js";
import { ownField } from "./own-fields.js";
import type { Message, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import type {
  HistoryAwareRetriever,
  HistoryAwareRetrieverOptions,
  RetrieverDocument
} from "./history-aware-retriever.js";

// Keep RED failures in named tests, rather than failing test collection on the missing module.
async function create(options: HistoryAwareRetrieverOptions): Promise<HistoryAwareRetriever> {
  const modulePath = "./history-aware-retriever.js";
  const loaded: unknown = await import(modulePath).catch(() => undefined);
  const factory = loaded === undefined ? undefined : ownField(loaded, "createHistoryAwareRetriever");
  expect(typeof factory, "createHistoryAwareRetriever must be exported").toBe("function");
  return (factory as (options: HistoryAwareRetrieverOptions) => HistoryAwareRetriever)(options);
}

const history: readonly Message[] = Object.freeze([
  Object.freeze({ role: "user", content: "Tell me about the Aurora camera." }),
  Object.freeze({ role: "assistant", content: "Aurora is a compact camera." })
]);
const question = "what about its price?";
const input = Object.freeze({ question, history });
const documents: RetrieverDocument[] = [{ id: "aurora", pageContent: "Aurora costs $50.", metadata: { source: "fixture" } }];

function fixture(response: unknown = { content: "  Aurora camera price\n" }) {
  const generate = vi.fn(async (_request: ModelRequest): Promise<ModelResponse> => response as ModelResponse);
  const provider: ModelProvider = { id: "fake", supports: ["text"], generate };
  const invoke = vi.fn(async (_query: string) => documents);
  const retriever = { invoke };
  const onError = vi.fn<(error: unknown) => void>();
  return { provider, retriever, generate, invoke, onError };
}

async function polluted(fields: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  const previous = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, value] of Object.entries(fields)) {
      previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      Object.defineProperty(Object.prototype, key, { value, writable: true, configurable: true });
    }
    await run();
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
      else Reflect.deleteProperty(Object.prototype, key);
    }
  }
}

describe("createHistoryAwareRetriever", () => {
  it("empty history retrieves the original question unchanged without calling the model or prompt", async () => {
    const f = fixture();
    const prompt = vi.fn(() => "unused");
    const chain = await create({ ...f, rephrase: prompt });
    const original = "  original question?\n";
    expect(await chain.invoke({ question: original, history: [] })).toBe(documents);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith(original);
    expect(f.generate).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it("rephrases once and retrieves using only the trimmed answer", async () => {
    const f = fixture();
    const chain = await create(f);
    expect(await chain.invoke(input)).toBe(documents);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith("Aurora camera price");
    expect(f.onError).not.toHaveBeenCalled();
  });

  it("includes history roles and text in chronological order before the question", async () => {
    const f = fixture();
    await (await create(f)).invoke(input);
    const request = f.generate.mock.calls[0]![0];
    const prompt = request.messages.map((message) => message.content).join("\n");
    expect(prompt).toContain("user: Tell me about the Aurora camera.");
    expect(prompt).toContain("assistant: Aurora is a compact camera.");
    expect(prompt.indexOf("Tell me about")).toBeLessThan(prompt.indexOf("Aurora is"));
    expect(prompt.indexOf("Aurora is")).toBeLessThan(prompt.indexOf(question));
    expect(prompt).toMatch(/standalone/i);
    expect(request.tools).toEqual([]);
    expect(request.modalities).toEqual(["text"]);
  });

  it("forwards the selected model and signal in the single-shot request", async () => {
    const f = fixture();
    const controller = new AbortController();
    await (await create({ ...f, model: "custom-model", signal: controller.signal })).invoke(input);
    expect(f.generate.mock.calls[0]![0].agent.model).toBe("custom-model");
    expect(f.generate.mock.calls[0]![0].signal).toBe(controller.signal);
  });

  it("defaults the request model to the provider id", async () => {
    const f = fixture();
    await (await create(f)).invoke(input);
    expect(f.generate.mock.calls[0]![0].agent.model).toBe("fake");
  });

  it("uses a custom prompt builder with the original readonly history and question", async () => {
    const f = fixture();
    const prompt = vi.fn(() => "Custom standalone-query prompt");
    await (await create({ ...f, rephrase: prompt })).invoke(input);
    expect(prompt).toHaveBeenCalledExactlyOnceWith(history, question);
    expect(f.generate.mock.calls[0]![0].messages).toContainEqual({ role: "user", content: "Custom standalone-query prompt" });
  });

  it("exposes rephrase without invoking retrieval", async () => {
    const f = fixture();
    const chain = await create(f);
    expect(await chain.rephrase(input)).toBe("Aurora camera price");
    expect(await chain.rephrase({ question: " unchanged ", history: [] })).toBe(" unchanged ");
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("concatenates response text blocks in order and ignores non-text media", async () => {
    const f = fixture({ content: [
      { type: "text", text: " Aurora " },
      { type: "image", url: "fixture://camera" },
      { type: "text", text: "camera price " }
    ] });
    await (await create(f)).invoke(input);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith("Aurora camera price");
  });

  it("includes history text blocks without serializing non-text media", async () => {
    const f = fixture();
    await (await create(f)).invoke({ question, history: [{ role: "user", content: [
      { type: "text", text: "Aurora " }, { type: "image", data: "not-prompt-text" }, { type: "text", text: "camera" }
    ] }] });
    const prompt = f.generate.mock.calls[0]![0].messages.map((message) => message.content).join("\n");
    expect(prompt).toContain("user: Aurora camera");
    expect(prompt).not.toContain("not-prompt-text");
  });

  it.each([
    ["blank string", { content: " \n\t" }],
    ["missing content", {}],
    ["null response", null],
    ["undefined response", undefined],
    ["number content", { content: 42 }],
    ["empty blocks", { content: [] }],
    ["media only", { content: [{ type: "image", url: "fixture://image" }] }],
    ["malformed text block", { content: [{ type: "text", text: 42 }] }],
    ["null block", { content: [null] }],
    ["unknown block", { content: [{ type: "unexpected", text: "query" }] }]
  ])("falls back and reports %s responses", async (_name, response) => {
    const f = fixture();
    f.generate.mockResolvedValue(response as ModelResponse);
    await (await create(f)).invoke(input);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith(question);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
  });

  it("reports a provider error unchanged and falls back to the original question", async () => {
    const f = fixture();
    const error = new Error("fixture provider failed");
    f.generate.mockRejectedValue(error);
    await (await create(f)).invoke(input);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith(question);
    expect(f.onError).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("falls back without an onError callback", async () => {
    const f = fixture({ content: "" });
    await (await create({ provider: f.provider, retriever: f.retriever })).invoke(input);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith(question);
  });

  it("does not let a throwing error reporter prevent fallback", async () => {
    const f = fixture({ content: "" });
    await (await create({ ...f, onError: () => { throw new Error("reporter failed"); } })).invoke(input);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith(question);
  });

  it.each([{ label: "empty", messages: [] }, { label: "nonempty", messages: history }])("rejects an already aborted caller signal without invoking dependencies ($label history)", async ({ messages }) => {
    const f = fixture();
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    controller.abort(reason);
    const chain = await create({ ...f, signal: controller.signal });
    await expect(chain.invoke({ question, history: messages })).rejects.toBe(reason);
    await expect(chain.rephrase({ question, history: messages })).rejects.toBe(reason);
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it("rejects caller cancellation while a provider ignores the signal", async () => {
    const f = fixture();
    const controller = new AbortController();
    f.generate.mockImplementation(async () => {
      controller.abort();
      return new Promise<ModelResponse>(() => {});
    });
    const chain = await create({ ...f, signal: controller.signal });
    await expect(chain.invoke(input)).rejects.toMatchObject({ name: "AbortError" });
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it.each(["ABORT_ERR", "ERR_ABORTED", "UND_ERR_ABORTED", "AbortError"])("propagates provider abort code %s without fallback", async (code) => {
    const f = fixture();
    const error = Object.assign(new Error("provider aborted"), { code });
    f.generate.mockRejectedValue(error);
    await expect((await create(f)).invoke(input)).rejects.toBe(error);
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it("propagates a provider AbortError name without fallback", async () => {
    const f = fixture();
    const error = new DOMException("provider aborted", "AbortError");
    f.generate.mockRejectedValue(error);
    await expect((await create(f)).invoke(input)).rejects.toBe(error);
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it("supports EchoModelProvider and a class-based retriever", async () => {
    class ClassRetriever {
      readonly queries: string[] = [];
      async invoke(query: string) { this.queries.push(query); return documents; }
    }
    const retriever = new ClassRetriever();
    const chain = await create({ provider: new EchoModelProvider(), retriever, rephrase: () => "Aurora camera price" });
    expect(await chain.invoke(input)).toBe(documents);
    expect(retriever.queries).toEqual(["Echo: Aurora camera price"]);
  });

  it("binds provider prototype methods to their receiver", async () => {
    class Provider implements ModelProvider {
      readonly id = "class-provider";
      readonly supports = ["text"] as const;
      readonly answer = "receiver-bound query";
      async generate(_request: ModelRequest) { return { content: this.answer }; }
    }
    const f = fixture();
    await (await create({ ...f, provider: new Provider() })).invoke(input);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith("receiver-bound query");
  });

  it("propagates retrieval failures without reporting or retrying them", async () => {
    const f = fixture();
    const error = new Error("retrieval failed");
    f.invoke.mockRejectedValue(error);
    await expect((await create(f)).invoke(input)).rejects.toBe(error);
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(f.onError).not.toHaveBeenCalled();
  });

  it("ignores Object.prototype option fields", async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    const inheritedPrompt = vi.fn(() => "polluted prompt");
    const inheritedError = vi.fn();
    await polluted({ model: "polluted model", signal: controller.signal, rephrase: inheritedPrompt, onError: inheritedError }, async () => {
      const chain = await create({ provider: f.provider, retriever: f.retriever });
      await chain.invoke(input);
      f.generate.mockResolvedValue({ content: "" });
      await chain.invoke(input);
    });
    expect(f.generate.mock.calls[0]![0].agent.model).toBe("fake");
    expect(f.generate.mock.calls[0]![0].signal).toBeUndefined();
    expect(inheritedPrompt).not.toHaveBeenCalled();
    expect(inheritedError).not.toHaveBeenCalled();
  });

  it.each(["provider", "retriever"] as const)("does not accept an Object.prototype %s dependency", async (key) => {
    const f = fixture();
    const options = { provider: f.provider, retriever: f.retriever };
    Reflect.deleteProperty(options, key);
    await polluted({ [key]: f[key] }, async () => {
      await expect(create(options)).rejects.toThrow(TypeError);
    });
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each(["generate", "invoke"] as const)("never calls an Object.prototype %s method", async (method) => {
    const f = fixture();
    const inherited = vi.fn(async () => method === "generate" ? { content: "polluted" } : documents);
    const options = method === "generate"
      ? { ...f, provider: { id: "missing-method", supports: ["text"] } as ModelProvider }
      : { ...f, retriever: {} as HistoryAwareRetrieverOptions["retriever"] };
    await polluted({ [method]: inherited }, async () => {
      await expect(create(options)).rejects.toThrow(TypeError);
    });
    expect(inherited).not.toHaveBeenCalled();
  });

  it("ignores inherited response content and error classification fields", async () => {
    const f = fixture({});
    await polluted({ content: "polluted query", code: "ABORT_ERR", name: "AbortError" }, async () => {
      const chain = await create(f);
      await chain.invoke(input);
      f.generate.mockRejectedValue({ message: "ordinary failure" });
      await chain.invoke(input);
    });
    expect(f.invoke.mock.calls).toEqual([[question], [question]]);
    expect(f.onError).toHaveBeenCalledTimes(2);
  });

  it.each(["type", "text"] as const)("ignores Object.prototype content-block %s", async (field) => {
    const block = field === "type" ? { text: "polluted query" } : { type: "text" };
    const f = fixture({ content: [block] });
    await polluted({ [field]: field === "type" ? "text" : "polluted query" }, async () => {
      await (await create(f)).invoke(input);
    });
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith(question);
    expect(f.onError).toHaveBeenCalledTimes(1);
  });

  it.each(["question", "history"] as const)("rejects missing input %s even when Object.prototype provides it", async (field) => {
    const f = fixture();
    const chain = await create(f);
    const malformed = { question, history };
    Reflect.deleteProperty(malformed, field);
    await polluted({ [field]: input[field] }, async () => {
      await expect(chain.invoke(malformed)).rejects.toThrow(TypeError);
    });
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("does not include Object.prototype history message fields in the prompt", async () => {
    const f = fixture();
    await polluted({ role: "polluted-role", content: "polluted-content" }, async () => {
      await (await create(f)).invoke({ question, history: [{} as Message, { role: "user", content: "actual history" }] });
    });
    const prompt = f.generate.mock.calls[0]![0].messages.map((message) => message.content).join("\n");
    expect(prompt).toContain("actual history");
    expect(prompt).not.toContain("polluted-role");
    expect(prompt).not.toContain("polluted-content");
  });
});
