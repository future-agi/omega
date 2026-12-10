import { describe, expect, it } from "vitest";
import type { ModelRequest } from "../types.js";
import { functionModel, scriptedModel } from "./scripted-model.js";

const request = (text = "x"): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: text }],
  tools: [],
  modalities: ["text"]
});

describe("scripted providers: invariants and errors", () => {
  it("streamed deltas concatenate back to the reply for generated texts with a non-space character; a whitespace-only reply streams no delta but still completes with its exact text", async () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const alphabet = ["a", "bc", " ", "  ", "\n", "\t", "é", "日本"];
    for (let i = 0; i < 60; i += 1) {
      const text = Array.from({ length: Math.floor(rnd() * 12) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
      const model = scriptedModel({ stream: true, turns: [text] });
      let joined = "";
      let completed = "";
      for await (const e of model.stream!(request())) {
        if (e.kind === "model.stream.delta") joined += String(e.content);
        if (e.kind === "model.stream.completed") completed = String(e.response!.content);
      }
      // A whitespace-only reply emits no delta (documented behaviour); any other text survives intact.
      if (text.trim().length > 0) expect(joined, JSON.stringify(text)).toBe(text);
      else expect(joined, JSON.stringify(text)).toBe("");
      expect(completed).toBe(text);
    }
  });

  it("a streamed error turn rejects the iteration instead of yielding a completed event", async () => {
    const model = scriptedModel({ stream: true, turns: [new Error("stream broke")] });
    const seen: string[] = [];
    await expect((async () => { for await (const e of model.stream!(request())) seen.push(e.kind); })()).rejects.toThrow("stream broke");
    expect(seen).toEqual([]);
  });

  it("a rejecting turn function propagates, and an async turn function is awaited", async () => {
    await expect(scriptedModel({ turns: [async () => { throw new Error("async boom"); }] }).generate(request())).rejects.toThrow("async boom");
    expect(await scriptedModel({ turns: [async () => "late"] }).generate(request())).toEqual({ content: "late" });
    expect(await scriptedModel({ turns: [async () => new Error("e") as never] }).generate(request()).catch((e: Error) => e.message)).toBe("e");
  });

  it("concurrent calls take turns in start order and each gets its own snapshot", async () => {
    const model = scriptedModel({ turns: ["one", "two", "three"] });
    const out = await Promise.all(["a", "b", "c"].map((t) => model.generate(request(t))));
    expect(out.map((r) => r.content)).toEqual(["one", "two", "three"]);
    expect(model.requests.map((r) => r.messages[0]!.content)).toEqual(["a", "b", "c"]);
  });

  it("passes the 1-based call number to turn functions and keeps the request unmodified", async () => {
    const calls: number[] = [];
    const model = functionModel({ respond: (_r, { call }) => { calls.push(call); return String(call); } });
    const req = request("keep");
    await model.generate(req);
    await model.generate(req);
    expect(calls).toEqual([1, 2]);
    expect(req.messages).toHaveLength(1);
  });

  it("supports option and tools are honoured; request without tools snapshots an empty list", async () => {
    const model = scriptedModel({ supports: ["text", "image"], turns: ["x"] });
    expect(model.supports).toEqual(["text", "image"]);
    const r = { ...request(), tools: undefined } as unknown as ModelRequest;
    await model.generate(r);
    expect(model.requests[0]!.tools).toEqual([]);
  });

  it("rejects non-array turns", () => {
    expect(() => scriptedModel({ turns: "nope" as never })).toThrow(/at least one scripted reply/);
  });
});
