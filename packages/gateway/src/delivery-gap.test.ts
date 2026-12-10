// A final reply is sent in order and never past a chunk that failed; a caller can resume after the accepted chunks.
import { describe, expect, it } from "vitest";
import { createGatewayRunner } from "./runner.js";
import { deliverStreaming } from "./delivery.js";
import type { MessageEvent, PlatformAdapter, SendResult } from "./types.js";

const event: MessageEvent = { source: { platform: "t", chatId: "c", userId: "u", chatType: "dm" }, text: "hi", messageId: "m1" };
const reply = ["x".repeat(10), "y".repeat(10), "z".repeat(10)].join("\n\n");
const runner = () => createGatewayRunner({ brain: { runTurn: async () => reply }, authorize: () => true });
const ok: SendResult = { success: true, messageId: "1" };
function adapter(sent: string[], script: (letter: string, nth: number) => SendResult): PlatformAdapter {
  const seen: Record<string, number> = {};
  return { platform: "t", maxMessageLength: 12, async send(_c, text) { const l = text[0]!; seen[l] = (seen[l] ?? 0) + 1; sent.push(l); return script(l, seen[l]!); } };
}

describe("deliverStreaming stops at the first chunk that failed", () => {
  it("sends no later chunk past a refused one, with and without retry", async () => {
    const sent: string[] = [];
    const refuse = adapter(sent, (l) => (l === "y" ? { success: false, error: "no", retryable: false } : ok));
    const result = await deliverStreaming({ adapter: refuse, runner: runner(), event });
    expect(result.delivered).toBe(false); expect(sent).toEqual(["x", "y"]);
    sent.length = 0;
    const throttled = adapter(sent, (l) => (l === "y" ? { success: false, error: "429", retryable: true } : ok));
    const retried = await deliverStreaming({ adapter: throttled, runner: runner(), event, retry: { sleep: async () => undefined } });
    expect(retried.delivered).toBe(false); expect(sent).toEqual(["x", "y", "y", "y"]);
  });
  it("progress: skips the chunks already accepted and reports each accepted chunk", async () => {
    const sent: string[] = [], accepted: number[] = [];
    const result = await deliverStreaming({ adapter: adapter(sent, () => ok), runner: runner(), event, progress: { start: 1, onSent: (count) => { accepted.push(count); } } });
    expect(result.delivered).toBe(true); expect(sent).toEqual(["y", "z"]); expect(accepted).toEqual([2, 3]);
  });
  it("progress: a chunk that fails is not counted and later ones are not sent", async () => {
    const sent: string[] = [], accepted: number[] = [];
    await deliverStreaming({ adapter: adapter(sent, (l) => (l === "z" ? { success: false, retryable: false } : ok)), runner: runner(), event,
      progress: { start: 0, onSent: (count) => { accepted.push(count); } } });
    expect(sent).toEqual(["x", "y", "z"]); expect(accepted).toEqual([1, 2]);
  });
  it("progress: an onSent that throws never stops the later chunks, after a send or after the final edit", async () => {
    const sent: string[] = [], accepted: number[] = [];
    const onSent = (count: number): void => { accepted.push(count); throw new Error("database is locked"); };
    const result = await deliverStreaming({ adapter: adapter(sent, () => ok), runner: runner(), event, progress: { start: 0, onSent } });
    expect(result.delivered).toBe(true); expect(sent).toEqual(["x", "y", "z"]); expect(accepted).toEqual([1, 2, 3]);
    sent.length = 0; accepted.length = 0;
    const streaming = createGatewayRunner({ brain: { runTurn: async ({ onProgress }) => { onProgress?.("x"); return reply; } }, authorize: () => true });
    const editing: PlatformAdapter = { ...adapter(sent, () => ok), async edit() { return ok; } };
    const edited = await deliverStreaming({ adapter: editing, runner: streaming, event, progress: { start: 0, onSent } });
    // "x" is the streamed placeholder that the final edit turns into chunk 1; "y" and "z" follow as new messages.
    expect(edited.delivered).toBe(true); expect(sent).toEqual(["x", "y", "z"]); expect(accepted).toEqual([1, 2, 3]);
  });
});
