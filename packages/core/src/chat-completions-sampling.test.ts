import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, StructuredResponsesProvider } from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

const request: ModelRequest = {
  agent: { id: "sampling-test", name: "Sampling test", instructions: "Reply briefly." },
  messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"]
};
const controls = { topP: 0.75, seed: 42, stop: ["END", "\n"] };
const wire = { top_p: 0.75, seed: 42, stop: ["END", "\n"] };

function fixture() {
  const bodies: JsonObject[] = [];
  const bytes: string[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "sampling-test", model: "fixture", baseUrl: "https://compatible.example/v1",
    fetch: async (_url, init) => {
      const serialized = String(init?.body);
      const body = JSON.parse(serialized) as JsonObject;
      bytes.push(serialized);
      bodies.push(body);
      return body.stream === true
        ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    }
  });
  return { provider, bodies, bytes };
}

function withControls(fields: Record<string, unknown>): ModelRequest {
  // Runtime validation must cover JavaScript callers as well; collect on the pre-option baseline.
  return { ...request, ...fields } as ModelRequest;
}

async function invoke(provider: ChatCompletionsCompatibleProvider | StructuredResponsesProvider, input: ModelRequest, stream: boolean) {
  if (!stream) return provider.generate(input);
  for await (const event of provider.stream(input)) void event;
}

type Penalties = Pick<ModelRequest, "frequencyPenalty" | "presencePenalty">;
function withPenalties(fields: Penalties): ModelRequest {
  return { ...request, ...fields };
}
const penaltyFields = [
  ["frequencyPenalty", "frequency_penalty"], ["presencePenalty", "presence_penalty"]
] as const;

for (const stream of [false, true]) describe(`Chat Completions penalties ${stream ? "stream" : "generate"}`, () => {
  for (const [field, wireField] of penaltyFields) {
    it(`serializes ${field} zero, endpoints and fractions`, async () => {
      for (const value of [0, -2, 2, -0.5, 0.5]) {
        const { provider, bodies } = fixture();
        await invoke(provider, withPenalties({ [field]: value }), stream);
        expect(bodies[0]).toHaveProperty(wireField, value);
        expect(bodies[0]).not.toHaveProperty(field);
        const other = wireField === "frequency_penalty" ? "presence_penalty" : "frequency_penalty";
        expect(bodies[0]).not.toHaveProperty(other);
      }
    });

    it(`serializes non-enumerable own ${field} without changing the caller`, async () => {
      for (const value of [0, -2, 2, 0.5, undefined]) {
        const { provider, bodies } = fixture();
        const input = Object.defineProperty({ ...request }, field, { value });
        const descriptor = Object.getOwnPropertyDescriptor(input, field);
        await invoke(provider, input, stream);
        if (value === undefined) expect(bodies[0]).not.toHaveProperty(wireField);
        else expect(bodies[0]).toHaveProperty(wireField, value);
        expect(Object.getOwnPropertyDescriptor(input, field)).toEqual(descriptor);
      }
    });

    it(`rejects non-enumerable invalid own ${field} before fetch`, async () => {
      for (const value of [3, -3, NaN, "0.5", null]) {
        const { provider, bodies } = fixture();
        const input = Object.defineProperty({ ...request }, field, { value });
        const outcome = invoke(provider, input, stream);
        await expect(outcome).rejects.toThrow(TypeError);
        await expect(outcome).rejects.toThrow(`${field} must be a finite number between -2 and 2.`);
        expect(bodies).toHaveLength(0);
      }
    });

    for (const enumerable of [true, false]) {
      it(`reads ${enumerable ? "enumerable" : "non-enumerable"} own ${field} getter once with the original receiver`, async () => {
        const { provider, bodies } = fixture();
        let reads = 0;
        const input = Object.defineProperty({ ...request }, field, {
          enumerable,
          get() { expect(this).toBe(input); return ++reads === 1 ? 0.5 : 3; }
        });
        await invoke(provider, input, stream);
        expect(reads).toBe(1);
        expect(bodies[0]).toHaveProperty(wireField, 0.5);
      });

      it(`propagates ${enumerable ? "enumerable" : "non-enumerable"} own ${field} getter errors before fetch`, async () => {
        const { provider, bodies } = fixture();
        const failure = new Error("caller accessor failed");
        let reads = 0;
        const input = Object.defineProperty({ ...request }, field, {
          enumerable, get() { reads++; throw failure; }
        });
        await expect(invoke(provider, input, stream)).rejects.toBe(failure);
        expect(reads).toBe(1);
        expect(bodies).toHaveLength(0);
      });
    }

    it(`rejects malformed ${field} with TypeError before fetch`, async () => {
      for (const value of [-2.01, 2.01, NaN, Infinity, -Infinity, "0.5", null, true, {}, [], 1n]) {
        const { provider, bodies } = fixture();
        const outcome = invoke(provider, withControls({ [field]: value }), stream);
        await expect(outcome).rejects.toThrow(TypeError);
        await expect(outcome).rejects.toThrow(new RegExp(`^${field} must be a finite number between -2 and 2\\.$`));
        expect(bodies).toHaveLength(0);
      }
    });
  }

  it("serializes both penalties independently alongside existing controls", async () => {
    const { provider, bodies } = fixture();
    await invoke(provider, { ...withPenalties({ frequencyPenalty: -0.5, presencePenalty: 1.5 }), ...controls }, stream);
    expect(bodies[0]).toMatchObject({ ...wire, frequency_penalty: -0.5, presence_penalty: 1.5 });
  });

  it("omitted and own undefined penalties preserve exact baseline bytes", async () => {
    const { provider, bytes } = fixture();
    await invoke(provider, request, stream);
    await invoke(provider, withControls({ frequencyPenalty: undefined, presencePenalty: undefined }), stream);
    const baseline = JSON.stringify({
      model: "fixture", messages: [{ role: "user", content: "Hello" }],
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {})
    });
    expect(bytes).toEqual([baseline, baseline]);
  });

  it("ignores prototype penalty values and getters", async () => {
    const { provider, bytes } = fixture();
    await invoke(provider, request, stream);
    for (const prototype of [
      { frequencyPenalty: 3, presencePenalty: -3 },
      {
        get frequencyPenalty(): never { throw new Error("inherited frequencyPenalty getter ran"); },
        get presencePenalty(): never { throw new Error("inherited presencePenalty getter ran"); }
      }
    ]) {
      const inherited = Object.assign(Object.create(prototype), request) as ModelRequest;
      await invoke(provider, inherited, stream);
    }
    expect(bytes).toEqual([bytes[0], bytes[0], bytes[0]]);
  });

  it("honors own penalties over inherited values", async () => {
    const { provider, bodies } = fixture();
    const input = Object.assign(Object.create({ frequencyPenalty: 3, presencePenalty: -3 }),
      withPenalties({ frequencyPenalty: 0, presencePenalty: 2 })) as ModelRequest & Penalties;
    await invoke(provider, input, stream);
    expect(bodies[0]).toMatchObject({ frequency_penalty: 0, presence_penalty: 2 });
  });

  it("Responses ignores penalties without validating or serializing them", async () => {
    const bytes: string[] = [];
    const provider = new StructuredResponsesProvider({
      id: "sampling-test", model: "fixture", baseUrl: "https://compatible.example/v1",
      fetch: async (_url, init) => {
        bytes.push(String(init?.body));
        return stream
          ? new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', { headers: { "content-type": "text/event-stream" } })
          : Response.json({ output: [] });
      }
    });
    await invoke(provider, request, stream);
    await invoke(provider, withPenalties({ frequencyPenalty: -2, presencePenalty: 2 }), stream);
    await invoke(provider, withControls({ frequencyPenalty: "invalid", presencePenalty: Infinity }), stream);
    for (const [field] of penaltyFields) {
      await invoke(provider, Object.defineProperty({ ...request }, field, { value: 3 }), stream);
    }
    expect(bytes).toEqual(Array(5).fill(bytes[0]));
    const body = JSON.parse(bytes[0]!) as JsonObject;
    for (const [field, wireField] of penaltyFields) {
      expect(body).not.toHaveProperty(field);
      expect(body).not.toHaveProperty(wireField);
    }
  });
});

describe("Chat Completions sampling controls", () => {
  it("ignores sampling controls inherited from a prototype", async () => {
    const { provider, bodies } = fixture();
    const inherited = Object.assign(Object.create({ seed: 7, stop: ["END"], topP: 9 }), request) as ModelRequest;
    await invoke(provider, inherited, false);
    expect(bodies[0]).not.toHaveProperty("seed");
    expect(bodies[0]).not.toHaveProperty("stop");
    expect(bodies[0]).not.toHaveProperty("top_p");
  });

  it("serializes topP seed and stop with wire spellings", async () => {
    const { provider, bodies } = fixture();
    await provider.generate(withControls(controls));
    expect(bodies[0]).toEqual({ model: "fixture", messages: [{ role: "user", content: "Hello" }], ...wire });
  });

  it("preserves seed zero", async () => {
    const { provider, bodies } = fixture();
    await provider.generate(withControls({ seed: 0 }));
    expect(bodies[0]?.seed).toBe(0);
  });

  it("rejects malformed sampling fields before fetch", async () => {
    const malformed: Record<string, unknown[]> = {
      topP: [0, -1, 1.01, NaN, Infinity, "0.5", null],
      seed: [0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "42", null],
      stop: [[], [""], [1], "END", null, ["a", "b", "c", "d", "e"], Array(1)]
    };
    for (const stream of [false, true]) for (const [field, values] of Object.entries(malformed)) for (const value of values) {
      const { provider, bodies } = fixture();
      await expect(invoke(provider, withControls({ [field]: value }), stream)).rejects.toThrow(new RegExp(field));
      expect(bodies).toHaveLength(0);
    }
    const { provider } = fixture();
    await expect(provider.generate(withControls({ stop: ["private-stop", ""] }))).rejects.toThrow(/^stop must be an array of 1 to 4 non-empty strings\.$/);
  });

  it("generate and stream serialize identical sampling controls", async () => {
    const { provider, bodies } = fixture();
    await invoke(provider, withControls(controls), false);
    await invoke(provider, withControls(controls), true);
    expect(bodies[0]).toMatchObject(wire);
    expect(bodies[1]).toEqual({ ...bodies[0], stream: true, stream_options: { include_usage: true } });
  });

  it("omitted controls leave request body unchanged", async () => {
    const { provider, bodies } = fixture();
    await provider.generate(withControls(controls));
    await provider.generate(request);
    expect(bodies[0]).toMatchObject(wire);
    expect(bodies[1]).toEqual({ model: "fixture", messages: [{ role: "user", content: "Hello" }] });
    await provider.generate(withControls({ topP: 1, seed: -1, stop: ["a", "b", "c", "d"] }));
    expect(bodies[2]).toMatchObject({ top_p: 1, seed: -1, stop: ["a", "b", "c", "d"] });
  });
});
