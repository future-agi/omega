import { describe, expect, it } from "vitest";

import { ComputerUseController } from "./controller.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runGeminiComputerUse } from "./native-gemini.js";
import { DEFAULT_NATIVE_SCREENSHOT_WINDOW, checkScreenshotWindow, windowAnthropicMessages, windowGeminiContents } from "./native.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

const OMITTED = "[earlier screenshot omitted]";

/** A fetch that answers with the given replies in order and keeps each request body as sent (images included). */
function wire(replies: unknown[]) {
  const bodies: Record<string, any>[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(replies[bodies.length - 1]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { bodies, fetch: fetchImpl };
}

const anthropicReplies = (steps: number) => [
  ...Array.from({ length: steps }, (_, i) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: `tu${i}`, name: "screenshot", input: {} }] })),
  { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] }
];
const geminiReplies = (steps: number) => [
  ...Array.from({ length: steps }, (_, i) => ({ candidates: [{ content: { parts: [{ functionCall: { id: `c${i}`, name: "take_screenshot", args: {} } }] } }] })),
  { candidates: [{ content: { parts: [{ text: "done" }] } }] }
];

const anthropicImages = (body: Record<string, any>) =>
  body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).flatMap((b: any) => (b.type === "tool_result" ? b.content : [])).filter((c: any) => c.type === "image").length;
const anthropicResults = (body: Record<string, any>) =>
  body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b.type === "tool_result");
const geminiImages = (body: Record<string, any>) =>
  body.contents.flatMap((c: any) => c.parts).flatMap((p: any) => (p.functionResponse ? (p.functionResponse.parts ?? []) : [p])).filter((p: any) => p.inlineData).length;

function controller() {
  return new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
}

describe("screenshot window option", () => {
  it("defaults to 3 and validates a whole number from 1 or Infinity", () => {
    expect(DEFAULT_NATIVE_SCREENSHOT_WINDOW).toBe(3);
    expect(checkScreenshotWindow(undefined)).toBe(3);
    expect(checkScreenshotWindow(1)).toBe(1);
    expect(checkScreenshotWindow(Infinity)).toBe(Infinity);
    for (const bad of [0, -1, 1.5, NaN, "3", null, -Infinity]) expect(() => checkScreenshotWindow(bad as never)).toThrow(/screenshotWindow/);
  });

  it("is refused by both loops before any request", async () => {
    const a = wire([]), g = wire([]);
    await expect(runAnthropicComputerUse({ controller: controller(), model: "m", apiKey: "k", task: "t", fetch: a.fetch, screenshotWindow: 0 })).rejects.toThrow(/screenshotWindow/);
    await expect(runGeminiComputerUse({ controller: controller(), url: "http://x", headers: async () => ({}), task: "t", fetch: g.fetch, screenshotWindow: 1.5 })).rejects.toThrow(/screenshotWindow/);
    expect(a.bodies).toEqual([]);
    expect(g.bodies).toEqual([]);
  });
});

describe("runAnthropicComputerUse keeps only the recent screenshots", () => {
  it("sends image data for the last 3 results by default, a placeholder in place of older ones, pairing intact", async () => {
    const w = wire(anthropicReplies(6));
    const result = await runAnthropicComputerUse({ controller: controller(), model: "m", apiKey: "k", task: "t", fetch: w.fetch, maxTurns: 10 });
    expect(result.finished).toBe(true);
    expect(w.bodies).toHaveLength(7);
    const last = w.bodies.at(-1)!;
    expect(anthropicImages(last)).toBe(3);
    const results = anthropicResults(last);
    expect(results.map((r: any) => r.tool_use_id)).toEqual(["tu0", "tu1", "tu2", "tu3", "tu4", "tu5"]);
    expect(results.slice(0, 3).map((r: any) => r.content)).toEqual([[{ type: "text", text: OMITTED }], [{ type: "text", text: OMITTED }], [{ type: "text", text: OMITTED }]]);
    expect(results.slice(3).every((r: any) => r.content.some((c: any) => c.type === "image"))).toBe(true);
    // Each tool_use still has its result in the next user message.
    for (const body of w.bodies) expect(anthropicImages(body)).toBeLessThanOrEqual(3);
  });

  it("keeps every screenshot with screenshotWindow: Infinity, and the last N for a smaller N", async () => {
    const all = wire(anthropicReplies(6));
    await runAnthropicComputerUse({ controller: controller(), model: "m", apiKey: "k", task: "t", fetch: all.fetch, maxTurns: 10, screenshotWindow: Infinity });
    expect(anthropicImages(all.bodies.at(-1)!)).toBe(6);
    const one = wire(anthropicReplies(4));
    await runAnthropicComputerUse({ controller: controller(), model: "m", apiKey: "k", task: "t", fetch: one.fetch, maxTurns: 10, screenshotWindow: 1 });
    expect(anthropicImages(one.bodies.at(-1)!)).toBe(1);
  });
});

describe("runGeminiComputerUse keeps only the recent screenshots", () => {
  it("counts the opening screenshot, keeps the last 3 and notes the dropped ones in text, keeping each functionResponse", async () => {
    const w = wire(geminiReplies(6));
    const result = await runGeminiComputerUse({ controller: controller(), url: "http://x", headers: async () => ({}), task: "t", fetch: w.fetch, maxTurns: 10 });
    expect(result.finished).toBe(true);
    const last = w.bodies.at(-1)!;
    expect(geminiImages(last)).toBe(3);
    const responses = last.contents.flatMap((c: any) => c.parts).filter((p: any) => p.functionResponse).map((p: any) => p.functionResponse);
    expect(responses.map((r: any) => r.id)).toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
    expect(responses.slice(0, 3).every((r: any) => r.parts === undefined && JSON.stringify(r.response).includes(OMITTED))).toBe(true);
    expect(responses.slice(3).every((r: any) => Array.isArray(r.parts) && r.parts.length === 1)).toBe(true);
    // The opening screenshot, in the task message, is replaced in place.
    expect(last.contents[0].parts).toEqual([{ text: "t" }, { text: OMITTED }]);
    for (const body of w.bodies) expect(geminiImages(body)).toBeLessThanOrEqual(3);
  });

  it("keeps every screenshot with screenshotWindow: Infinity", async () => {
    const w = wire(geminiReplies(5));
    await runGeminiComputerUse({ controller: controller(), url: "http://x", headers: async () => ({}), task: "t", fetch: w.fetch, maxTurns: 10, screenshotWindow: Infinity });
    expect(geminiImages(w.bodies.at(-1)!)).toBe(6);
  });
});

describe("screenshot window: pairing, batches, the history and the option read", () => {
  /** Every assistant tool_use id of a request is answered by a tool_result in the next user message. */
  const pairingHolds = (body: Record<string, any>) => {
    const messages = body.messages as any[];
    return messages.every((message, i) => {
      if (message.role !== "assistant") return true;
      const used = message.content.filter((b: any) => b.type === "tool_use").map((b: any) => b.id);
      const next = messages[i + 1];
      const answered = next === undefined ? [] : next.content.filter((b: any) => b.type === "tool_result").map((b: any) => b.tool_use_id);
      return next === undefined ? used.length === 0 || i === messages.length - 1 : JSON.stringify(used) === JSON.stringify(answered);
    });
  };

  it("keeps every tool_use paired with its result in the next user message, in every request", async () => {
    const w = wire(anthropicReplies(6));
    await runAnthropicComputerUse({ controller: controller(), model: "m", apiKey: "k", task: "t", fetch: w.fetch, maxTurns: 10 });
    for (const body of w.bodies.slice(1)) expect(pairingHolds(body)).toBe(true);
  });

  it("drops the oldest images first inside a batch of several tool results, keeping the results without an image", async () => {
    const batch = (i: number) => ({
      stop_reason: "tool_use",
      content: [
        { type: "tool_use", id: `s${i}`, name: "screenshot", input: {} },
        { type: "tool_use", id: `k${i}`, name: "key", input: { text: "Return" } },
        { type: "tool_use", id: `z${i}`, name: "screenshot", input: {} }
      ]
    });
    const w = wire([batch(0), batch(1), { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] }]);
    await runAnthropicComputerUse({ controller: controller(), model: "m", apiKey: "k", task: "t", fetch: w.fetch, maxTurns: 10, screenshotWindow: 2 });
    const last = w.bodies.at(-1)!;
    expect(anthropicImages(last)).toBe(2);
    const results = anthropicResults(last);
    expect(results.map((r: any) => r.tool_use_id)).toEqual(["s0", "k0", "z0", "s1", "k1", "z1"]);
    expect(results[0].content).toEqual([{ type: "text", text: OMITTED }]);
    expect(results[2].content).toEqual([{ type: "text", text: OMITTED }]);
    expect(results[1].content).toEqual([{ type: "text", text: "OK" }]);
    expect(results[3].content.some((c: any) => c.type === "image")).toBe(true);
    expect(results[5].content.some((c: any) => c.type === "image")).toBe(true);
    expect(pairingHolds(last)).toBe(true);
  });

  it("windowing leaves the history it is given unchanged", () => {
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
    const messages = [
      { role: "user", content: "t" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "screenshot", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [image] }] },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "screenshot", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: [image] }] }
    ];
    const before = JSON.stringify(messages);
    const windowed = windowAnthropicMessages(Object.freeze(messages.map((m) => Object.freeze(m))) as never, 1);
    expect(JSON.stringify(messages)).toBe(before);
    expect(JSON.stringify(windowed)).toContain(OMITTED);
    const inlineData = { inlineData: { mimeType: "image/png", data: "AAAA" } };
    const contents = [
      { role: "user", parts: [{ text: "t" }, inlineData] },
      { role: "model", parts: [{ functionCall: { id: "c", name: "take_screenshot", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "c", name: "take_screenshot", response: { status: "ok" }, parts: [inlineData] } }] }
    ];
    const geminiBefore = JSON.stringify(contents);
    const geminiWindowed = windowGeminiContents(contents, 1);
    expect(JSON.stringify(contents)).toBe(geminiBefore);
    expect(JSON.stringify(geminiWindowed)).toContain(OMITTED);
  });

  it("starts nothing and sends nothing when the option is refused", async () => {
    const desktop = new RecordingDesktop();
    const refused = new ComputerUseController({ desktop, settleMs: 0 });
    const a = wire([]);
    await expect(runAnthropicComputerUse({ controller: refused, model: "m", apiKey: "k", task: "t", fetch: a.fetch, screenshotWindow: 0 })).rejects.toThrow(/screenshotWindow/);
    const g = wire([]);
    await expect(runGeminiComputerUse({ controller: refused, url: "http://x", headers: async () => ({}), task: "t", fetch: g.fetch, screenshotWindow: -2 })).rejects.toThrow(/screenshotWindow/);
    expect(desktop.isRunning()).toBe(false);
    expect(desktop.screenshots).toBe(0);
    expect(desktop.performed).toEqual([]);
  });

  it("names the bad value for NaN and for a BigInt", () => {
    expect(() => checkScreenshotWindow(NaN)).toThrow(/got NaN/);
    expect(() => checkScreenshotWindow(5n as never)).toThrow(/screenshotWindow.*got 5/);
  });

  it("keeps the last 1 screenshot in a Gemini run with screenshotWindow: 1", async () => {
    const w = wire(geminiReplies(3));
    await runGeminiComputerUse({ controller: controller(), url: "http://x", headers: async () => ({}), task: "t", fetch: w.fetch, maxTurns: 10, screenshotWindow: 1 });
    for (const body of w.bodies) expect(geminiImages(body)).toBeLessThanOrEqual(1);
    expect(geminiImages(w.bodies.at(-1)!)).toBe(1);
    expect(w.bodies.at(-1)!.contents[0].parts).toEqual([{ text: "t" }, { text: OMITTED }]);
  });

  it("reads screenshotWindow only from the options object, not from a polluted prototype", async () => {
    Object.defineProperty(Object.prototype, "screenshotWindow", { value: Infinity, configurable: true, writable: true });
    try {
      const a = wire(anthropicReplies(6));
      await runAnthropicComputerUse({ controller: controller(), model: "m", apiKey: "k", task: "t", fetch: a.fetch, maxTurns: 10 });
      expect(anthropicImages(a.bodies.at(-1)!)).toBe(3);
      const g = wire(geminiReplies(6));
      await runGeminiComputerUse({ controller: controller(), url: "http://x", headers: async () => ({}), task: "t", fetch: g.fetch, maxTurns: 10 });
      expect(geminiImages(g.bodies.at(-1)!)).toBe(3);
    } finally {
      delete (Object.prototype as Record<string, unknown>).screenshotWindow;
    }
  });
});
