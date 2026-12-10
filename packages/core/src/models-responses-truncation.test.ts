import { describe, expect, it, vi } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  withModelProviderOperationDeadline,
  type StructuredResponsesOptions
} from "./models.js";
import { structuredResponsesModel } from "./framework.js";
import { maskModelRequestForProvider, registerKnownSecretValuesSource } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Deterministic wire fixtures only: no provider credentials or network.
const request: ModelRequest = {
  agent: { id: "truncation", name: "Truncation", model: "responses-fixture", instructions: "Answer." },
  messages: [{ role: "user", content: "Hello" }],
  tools: [],
  modalities: ["text"]
};
const modes = ["generate", "stream", "requireStream"] as const;
type Mode = typeof modes[number];
const values = ["auto", "disabled"] as const;
const absentBody = '{"model":"responses-fixture","input":[{"role":"user","content":"Hello"}]}';

function fixture(overrides: Partial<StructuredResponsesOptions> = {}) {
  const bodies: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const body = String(init?.body);
    bodies.push(body);
    if (JSON.parse(body).stream) {
      return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
        headers: { "content-type": "text/event-stream" }
      });
    }
    return Response.json({ status: "completed", output: [] });
  });
  const options: StructuredResponsesOptions = {
    id: "responses-fixture", model: "responses-fixture", baseUrl: "https://responses.example.test/v1",
    fetch, ...overrides
  };
  return { options, fetch, bodies };
}

async function dispatch(options: StructuredResponsesOptions, input: ModelRequest, mode: Mode = "generate") {
  // Do not spread options: own non-enumerable fields must reach the actual constructor.
  if (mode === "requireStream") Object.defineProperty(options, "requireStream", { value: true, enumerable: true });
  const provider = new StructuredResponsesProvider(options);
  if (mode === "stream") {
    for await (const _event of provider.stream(input)) { /* drain the synthetic stream */ }
  } else {
    await provider.generate(input);
  }
}

function ownTruncation<T extends object>(target: T, value: unknown, enumerable: boolean): T {
  return Object.defineProperty(target, "truncation", { value, enumerable });
}

const invalidValues: readonly { label: string; value: unknown }[] = [
  { label: "empty string", value: "" }, { label: "uppercase AUTO", value: "AUTO" },
  { label: "mixed-case Disabled", value: "Disabled" }, { label: "none", value: "none" },
  { label: "trailing space", value: "auto " }, { label: "null", value: null },
  { label: "boolean", value: false }, { label: "zero", value: 0 },
  { label: "NaN", value: NaN }, { label: "object", value: {} },
  { label: "empty array", value: [] }, { label: "array containing auto", value: ["auto"] }
];

describe("Responses truncation", () => {
  describe.each(modes)("%s", (mode) => {
    it.each(values)("serializes provider default %s", async (truncation) => {
      const wire = fixture({ truncation });
      await dispatch(wire.options, request, mode);
      expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", truncation);
      expect(wire.fetch).toHaveBeenCalledTimes(1);
    });

    it.each(values)("serializes request override %s", async (truncation) => {
      const wire = fixture();
      const input: ModelRequest = { ...request, truncation };
      await dispatch(wire.options, input, mode);
      expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", truncation);
    });

    it.each(values)("request %s wins over the opposite provider default", async (truncation) => {
      const wire = fixture({ truncation: truncation === "auto" ? "disabled" : "auto" });
      await dispatch(wire.options, { ...request, truncation }, mode);
      expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", truncation);
    });

    it("keeps the absent request body byte-identical", async () => {
      const wire = fixture();
      await dispatch(wire.options, request, mode);
      expect(wire.bodies).toEqual([mode === "generate" ? absentBody : absentBody.slice(0, -1) + ',"stream":true}']);
    });

    it("treats explicit undefined as absent", async () => {
      const wire = fixture({ truncation: undefined });
      await dispatch(wire.options, { ...request, truncation: undefined }, mode);
      expect(wire.bodies).toEqual([mode === "generate" ? absentBody : absentBody.slice(0, -1) + ',"stream":true}']);
    });

    it("uses the provider default when the request value is undefined", async () => {
      const wire = fixture({ truncation: "disabled" });
      await dispatch(wire.options, { ...request, truncation: undefined }, mode);
      expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", "disabled");
    });

    it.each([true, false])("preserves own fields (enumerable=%s) through cloning", async (enumerable) => {
      const wire = fixture();
      ownTruncation(wire.options, "auto", enumerable);
      await dispatch(wire.options, request, mode);
      expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", "auto");
      const override = fixture({ truncation: "auto" });
      const input = ownTruncation({ ...request }, "disabled", enumerable);
      await dispatch(override.options, input, mode);
      expect(JSON.parse(override.bodies[0]!)).toHaveProperty("truncation", "disabled");
      expect(Object.getOwnPropertyDescriptor(input, "truncation")?.enumerable).toBe(enumerable);
    });

    it.each(["auto", "invalid", null])("ignores inherited truncation %s", async (truncation) => {
      const wire = fixture();
      Object.setPrototypeOf(wire.options, { truncation });
      const input = Object.setPrototypeOf({ ...request }, { truncation });
      await dispatch(wire.options, input, mode);
      expect(JSON.parse(wire.bodies[0]!)).not.toHaveProperty("truncation");
      const withDefault = fixture({ truncation: "disabled" });
      await dispatch(withDefault.options, input, mode);
      expect(JSON.parse(withDefault.bodies[0]!)).toHaveProperty("truncation", "disabled");
    });

    it.each(invalidValues)("rejects invalid request value $label before fetch", async ({ value: invalid }) => {
      const wire = fixture({ truncation: "auto" });
      const input: ModelRequest = { ...request, truncation: invalid as ModelRequest["truncation"] };
      await expect(dispatch(wire.options, input, mode)).rejects.toThrow(TypeError);
      await expect(dispatch(fixture({ truncation: "auto" }).options, input, mode)).rejects.toThrow(/truncation/);
      expect(wire.fetch).not.toHaveBeenCalled();
    });

    it.each(["disabled", null])("reads a non-enumerable accessor %s once with the original receiver", async (truncation) => {
      const wire = fixture({ truncation: "auto" });
      const input = { ...request };
      const getter = vi.fn(function (this: ModelRequest) {
        expect(this).toBe(input);
        return truncation;
      });
      Object.defineProperty(input, "truncation", { get: getter, enumerable: false });
      if (truncation === null) {
        await expect(dispatch(wire.options, input, mode)).rejects.toThrow(/truncation/);
        expect(wire.fetch).not.toHaveBeenCalled();
      } else {
        await dispatch(wire.options, input, mode);
        expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", truncation);
        expect(wire.fetch).toHaveBeenCalledTimes(1);
      }
      expect(getter).toHaveBeenCalledTimes(1);
    });

    it("rejects an invalid non-enumerable request field before fetch", async () => {
      const wire = fixture({ truncation: "auto" });
      await expect(dispatch(wire.options, ownTruncation({ ...request }, null, false), mode))
        .rejects.toThrow(/truncation/);
      expect(wire.fetch).not.toHaveBeenCalled();
    });
  });

  it.each(invalidValues)("rejects invalid provider default $label before fetch even with a valid override", async ({ value: invalid }) => {
    const wire = fixture({ truncation: invalid as StructuredResponsesOptions["truncation"] });
    await expect(dispatch(wire.options, { ...request, truncation: "disabled" })).rejects.toThrow(TypeError);
    expect(wire.fetch).not.toHaveBeenCalled();
  });

  it("rejects an invalid non-enumerable provider field before fetch", async () => {
    const wire = fixture();
    await expect(dispatch(ownTruncation(wire.options, null, false), request)).rejects.toThrow(/truncation/);
    expect(wire.fetch).not.toHaveBeenCalled();
  });

  it("preserves request truncation through tool-result media projection", async () => {
    const wire = fixture({ truncation: "auto" });
    const input: ModelRequest = {
      ...request,
      messages: [{ role: "tool", toolCallId: "call", content: [{ type: "audio", data: "AA==", mimeType: "audio/wav" }] }]
    };
    ownTruncation(input, "disabled", false);
    await dispatch(wire.options, input);
    expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", "disabled");
  });

  it("validates non-enumerable request truncation during hard-budget estimation", () => {
    const wire = fixture();
    const provider = new StructuredResponsesProvider(wire.options);
    expect(() => provider.hardBudget.estimateInputTokens(ownTruncation({ ...request }, null, false)))
      .toThrow(/truncation/);
    expect(wire.fetch).not.toHaveBeenCalled();
  });
});

describe.each(["generate", "stream"] as const)("Responses truncation boundaries: %s", (mode) => {
  async function dispatchBoundary(build: () => ModelProvider, input: ModelRequest) {
    const provider = build();
    if (mode === "generate") await provider.generate(input);
    else {
      if (provider.stream === undefined) throw new Error("Fixture stream is missing.");
      for await (const _event of provider.stream(input)) { /* drain the synthetic stream */ }
    }
  }

  describe.each(["unchanged", "masked", "withheld"] as const)("deadline wrapper with %s messages", (masking) => {
    const secret = "truncation-boundary-fixture-secret";
    function maskedInput(truncation: unknown) {
      return ownTruncation({
        ...request,
        messages: [{ role: "system" as const, content: secret }, ...request.messages]
      }, truncation, false);
    }
    function registerSource() {
      return registerKnownSecretValuesSource(() => ({
        values: masking === "masked" ? [secret] : [], complete: masking !== "withheld"
      }));
    }

    it("preserves a non-enumerable request override over the provider default", async () => {
      const unregister = registerSource();
      try {
        const wire = fixture({ truncation: "auto" });
        const input = maskedInput("disabled");
        await dispatchBoundary(() => withModelProviderOperationDeadline(new StructuredResponsesProvider(wire.options), 1000), input);
        expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", "disabled");
        expect(wire.fetch).toHaveBeenCalledTimes(1);
        expect(Object.getOwnPropertyDescriptor(input, "truncation")?.enumerable).toBe(false);
        expect(input.messages[0]!.content).toBe(secret);
        if (masking !== "unchanged") expect(wire.bodies[0]).not.toContain(secret);
      } finally { unregister(); }
    });

    it.each(["WeakMap", "non-enumerable sibling"] as const)("reads a deferred truncation getter from the original receiver's %s once", async (storage) => {
      const unregister = registerSource();
      try {
        const wire = fixture({ truncation: "auto" });
        const input: ModelRequest = {
          ...request, messages: [{ role: "system", content: secret }, ...request.messages]
        };
        const overrides = new WeakMap<object, ModelRequest["truncation"]>([[input, "disabled"]]);
        Object.defineProperty(input, "truncationOverride", { value: "disabled", enumerable: false });
        const getter = vi.fn(function (this: ModelRequest) {
          return storage === "WeakMap" ? overrides.get(this) : Reflect.get(this, "truncationOverride");
        });
        Object.defineProperty(input, "truncation", { get: getter, enumerable: false });
        const masked = maskModelRequestForProvider(input);
        expect(getter).not.toHaveBeenCalled();
        await dispatchBoundary(() => withModelProviderOperationDeadline(new StructuredResponsesProvider(wire.options), 1000), masked);
        expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", "disabled");
        expect(wire.fetch).toHaveBeenCalledTimes(1);
        expect(getter).toHaveBeenCalledTimes(1);
        expect(getter.mock.contexts).toEqual([input]);
        expect(Object.getOwnPropertyDescriptor(input, "truncation")).toEqual({
          get: getter, set: undefined, enumerable: false, configurable: false
        });
        expect(input.messages[0]!.content).toBe(secret);
        if (masking === "unchanged") expect(wire.bodies[0]).toContain(secret);
        else expect(wire.bodies[0]).not.toContain(secret);
      } finally { unregister(); }
    });

    it("rejects a non-enumerable null request override before fetch", async () => {
      const unregister = registerSource();
      try {
        const wire = fixture({ truncation: "auto" });
        await expect(dispatchBoundary(
          () => withModelProviderOperationDeadline(new StructuredResponsesProvider(wire.options), 1000), maskedInput(null)
        )).rejects.toThrow(new TypeError('Responses truncation must be "auto" or "disabled".'));
        expect(wire.fetch).not.toHaveBeenCalled();
      } finally { unregister(); }
    });
  });

  it.each(values)("public factory preserves non-enumerable provider default %s", async (truncation) => {
    const wire = fixture();
    ownTruncation(wire.options, truncation, false);
    await dispatchBoundary(() => structuredResponsesModel(wire.options), request);
    expect(JSON.parse(wire.bodies[0]!)).toHaveProperty("truncation", truncation);
    expect(wire.fetch).toHaveBeenCalledTimes(1);
    expect(Object.getOwnPropertyDescriptor(wire.options, "truncation")?.enumerable).toBe(false);
  });

  it("public factory rejects a non-enumerable null default before fetch even with a valid override", async () => {
    const wire = fixture();
    ownTruncation(wire.options, null, false);
    await expect(dispatchBoundary(() => structuredResponsesModel(wire.options), { ...request, truncation: "disabled" }))
      .rejects.toThrow(new TypeError('Responses truncation must be "auto" or "disabled".'));
    expect(wire.fetch).not.toHaveBeenCalled();
  });

  it.each(["auto", "invalid", null])("public factory ignores inherited default %s", async (truncation) => {
    const wire = fixture();
    Object.setPrototypeOf(wire.options, { truncation });
    await dispatchBoundary(() => structuredResponsesModel(wire.options), request);
    expect(wire.bodies).toEqual([mode === "generate" ? absentBody : absentBody.slice(0, -1) + ',"stream":true}']);
  });
});

describe("Shared masking preserves Responses truncation descriptors", () => {
  it.each(["unchanged", "masked", "withheld"] as const)("copies the accessor without reading it with %s messages", (masking) => {
    const secret = "mask-truncation-descriptor-fixture-secret";
    const unregister = registerKnownSecretValuesSource(() => ({
      values: masking === "masked" ? [secret] : [], complete: masking !== "withheld"
    }));
    try {
      const input: ModelRequest = {
        ...request, messages: [{ role: "system", content: secret }, ...request.messages]
      };
      const getter = vi.fn(() => "disabled");
      Object.defineProperty(input, "truncation", { get: getter, enumerable: false });
      const masked = maskModelRequestForProvider(input);
      expect(masked).not.toBe(input);
      expect(getter).not.toHaveBeenCalled();
      expect(Object.getOwnPropertyDescriptor(masked, "truncation"))
        .toEqual(Object.getOwnPropertyDescriptor(input, "truncation"));
      if (masking === "unchanged") expect(masked.messages[0]!.content).toBe(secret);
      else expect(masked.messages[0]!.content).not.toContain(secret);
      expect(input.messages[0]!.content).toBe(secret);
    } finally { unregister(); }
  });
});

describe("Chat Completions ignores Responses truncation", () => {
  describe.each(["generate", "stream"] as const)("%s", (mode) => {
    describe.each(["direct", "deadline wrapper"] as const)("%s", (boundary) => {
      it.each(["unchanged", "masked", "withheld"] as const)("never reads a throwing non-enumerable truncation getter with %s messages", async (masking) => {
        const secret = "chat-truncation-getter-fixture-secret";
        const unregister = registerKnownSecretValuesSource(() => ({
          values: masking === "masked" ? [secret] : [], complete: masking !== "withheld"
        }));
        try {
          const bodies: string[] = [];
          const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
            bodies.push(String(init?.body));
            return mode === "stream"
              ? new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
                headers: { "content-type": "text/event-stream" }
              })
              : Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
          });
          const direct = new ChatCompletionsCompatibleProvider({
            id: "chat-fixture", model: "chat-fixture", baseUrl: "https://chat.example.test/v1", fetch
          });
          const provider = boundary === "direct" ? direct : withModelProviderOperationDeadline(direct, 1000);
          const getter = vi.fn(() => { throw new Error("Chat must not read Responses truncation"); });
          const input: ModelRequest = {
            ...request, messages: [{ role: "system", content: secret }, ...request.messages]
          };
          Object.defineProperty(input, "truncation", { get: getter, enumerable: false });
          const outcome = await (async () => {
            if (mode === "generate") await provider.generate(input);
            else {
              if (provider.stream === undefined) throw new Error("Fixture stream is missing.");
              for await (const _event of provider.stream(input)) { /* drain the synthetic stream */ }
            }
          })().catch((error: unknown) => error);
          expect.soft(fetch).toHaveBeenCalledTimes(1);
          expect.soft(getter).not.toHaveBeenCalled();
          expect(outcome).toBeUndefined();
          expect(JSON.parse(bodies[0]!)).not.toHaveProperty("truncation");
          if (masking === "unchanged") expect(bodies[0]).toContain(secret);
          else expect(bodies[0]).not.toContain(secret);
          expect(input.messages[0]!.content).toBe(secret);
          expect(Object.getOwnPropertyDescriptor(input, "truncation")).toEqual({
            get: getter, set: undefined, enumerable: false, configurable: false
          });
        } finally { unregister(); }
      });
    });
  });

  it.each([...values, null, "invalid"])("never emits truncation %s", async (truncation) => {
    const bodies: string[] = [];
    const provider = new ChatCompletionsCompatibleProvider({
      id: "chat-fixture", model: "chat-fixture", baseUrl: "https://chat.example.test/v1",
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
      }
    });
    await provider.generate(request);
    await provider.generate({ ...request, truncation: truncation as ModelRequest["truncation"] });
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[1]!)).not.toHaveProperty("truncation");
  });
});
