import { describe, expect, it } from "vitest";
import { runAgent } from "../framework.js";
import { isTestFetch } from "../test-fetch-mark.js";
import { lastUserText, withRoutedReplay } from "./routed-replay.js";

const MODEL = "openai:gpt-4o-mini";
const ask = (name: string, question: string, streaming: "auto" | "off" = "auto") =>
  runAgent({ name, instructions: `You are ${name}.`, model: MODEL, tools: [] }, question, streaming === "off" ? { streaming: "off" } : {});

describe("withRoutedReplay", () => {
  it("answers overlapping calls by what each model was shown, not by arrival order", async () => {
    const { result, requests } = await withRoutedReplay(
      MODEL,
      (view) => ({ text: `${view.system.replace("You are ", "").replace(".", "")} heard: ${lastUserText(view)}` }),
      () => Promise.all([ask("alpha", "first question"), ask("beta", "second question", "off"), ask("gamma", "third question")])
    );
    expect(result.map((r) => r.content)).toEqual(["alpha heard: first question", "beta heard: second question", "gamma heard: third question"]);
    expect(requests).toHaveLength(3);
    expect(new Set(requests.map((r) => r.view.stream))).toEqual(new Set([true, false]));
    expect(requests.every((r) => r.view.wire === "responses")).toBe(true);
  });

  it("installs a fetch marked as a test's stand-in, so a Vertex provider built in the run calls it, and puts the original back", async () => {
    const before = globalThis.fetch;
    const { result } = await withRoutedReplay(MODEL, () => ({ text: "ok" }), async () => isTestFetch(globalThis.fetch));
    expect(result).toBe(true);
    expect(globalThis.fetch).toBe(before);
    expect(isTestFetch(globalThis.fetch)).toBe(false);
  });

  it("serves a vendor error instead of a reply", async () => {
    await expect(withRoutedReplay(MODEL, () => ({ status: 429, message: "slow down" }), () => ask("a", "hi", "off"))).rejects.toThrow(/429[\s\S]*slow down/);
  });

  it("fails the run when a request goes elsewhere, or when the responder throws, even if the run swallowed it", async () => {
    await expect(
      withRoutedReplay(MODEL, () => ({ text: "x" }), () =>
        runAgent({ name: "a", instructions: "x", model: "anthropic:claude-sonnet-4-6", tools: [] }, "hi").catch(() => "swallowed")
      )
    ).rejects.toThrow(/Routed replay failed:\n- request 1 went to https:\/\/api\.anthropic\.com\/v1\/messages, not https:\/\/api\.openai\.com\/v1\/responses/);
    await expect(
      withRoutedReplay(MODEL, () => {
        throw new Error("no answer for this one");
      }, () => ask("a", "hi").catch(() => "swallowed"))
    ).rejects.toThrow("Routed replay failed:\n- request 1: no answer for this one");
  });

  it("records each request's headers with credentials redacted, as RecordedRequest documents", async () => {
    const { requests } = await withRoutedReplay(MODEL, () => ({ text: "ok" }), () =>
      fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { authorization: "Bearer sk-not-a-real-key", "content-type": "application/json", "x-trace": "t1" },
        body: JSON.stringify({ model: "gpt-4o-mini", input: "hi" })
      })
    );
    expect(requests[0]!.headers).toEqual({ authorization: "<redacted>", "content-type": "application/json", "x-trace": "t1" });
    expect(requests[0]!.method).toBe("POST");
  });

  it("fails a request whose body is not JSON with a message naming its URL, even if the run swallowed it", async () => {
    const post = () => fetch("https://api.openai.com/v1/responses", { method: "POST", body: "not json" });
    await expect(withRoutedReplay(MODEL, () => ({ text: "x" }), post)).rejects.toThrow(
      /^Routed replay: request 1 \(POST https:\/\/api\.openai\.com\/v1\/responses\) has a body that is not JSON: not json$/
    );
    await expect(withRoutedReplay(MODEL, () => ({ text: "x" }), () => post().catch(() => "swallowed"))).rejects.toThrow(
      "Routed replay failed:\n- request 1 (POST https://api.openai.com/v1/responses) has a body that is not JSON: not json"
    );
  });

  it("numbers requests that overlap one by one, so their reply ids differ", async () => {
    const post = (input: string) =>
      fetch("https://api.openai.com/v1/responses", { method: "POST", body: JSON.stringify({ model: "gpt-4o-mini", input }) }).then((r) => r.json());
    const { result } = await withRoutedReplay(MODEL, () => ({ text: "ok" }), () => Promise.all([post("a"), post("b"), post("c")]));
    expect(new Set((result as { id: string }[]).map((reply) => reply.id)).size).toBe(3);
  });

  it("numbers overlapping Request objects one by one too, though their bodies are read asynchronously", async () => {
    const post = (input: string) =>
      fetch(new Request("https://api.openai.com/v1/responses", { method: "POST", body: JSON.stringify({ model: "gpt-4o-mini", input }) })).then((r) => r.json());
    const { result } = await withRoutedReplay(MODEL, () => ({ text: "ok" }), () => Promise.all([post("a"), post("b"), post("c")]));
    expect(new Set((result as { id: string }[]).map((reply) => reply.id)).size).toBe(3);
  });

  it("puts fetch back afterwards", async () => {
    const before = globalThis.fetch;
    await withRoutedReplay(MODEL, () => ({ text: "ok" }), () => ask("a", "hi"));
    expect(globalThis.fetch).toBe(before);
  });
});

describe("lastUserText", () => {
  it("is the text of the last user message, or empty", () => {
    const view = { wire: "responses" as const, model: "m", stream: false, system: "", tools: [], toolResults: [], messages: [{ role: "user", text: "one" }, { role: "assistant", text: "a" }, { role: "user", text: "two" }] };
    expect(lastUserText(view)).toBe("two");
    expect(lastUserText({ ...view, messages: [] })).toBe("");
  });
});
