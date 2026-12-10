import { describe, expect, it } from "vitest";
import { chunkMessage } from "./chunk.js";
import { deliverStreaming } from "./delivery.js";
import { createGatewayRunner } from "./runner.js";
import type { GatewayBrain, MessageEvent, PlatformAdapter } from "./types.js";

const nonBmp = String.fromCodePoint(0x1f600);
const event: MessageEvent = {
  source: { platform: "test", chatId: "c1", userId: "u1", chatType: "dm" },
  text: "go",
  messageId: "in1"
};
type Call = { op: "send" | "edit"; text: string };

// A UTF-8 round trip replaces isolated surrogates, but preserves valid pairs.
function expectValidChunks(chunks: string[], limit: number): void {
  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(limit);
    expect(Buffer.from(chunk, "utf8").toString("utf8")).toBe(chunk);
  }
}

function recordingAdapter(calls: Call[], maxMessageLength = 4096): PlatformAdapter {
  return {
    platform: "test",
    maxMessageLength,
    async send(_chatId, text) {
      calls.push({ op: "send", text });
      return { success: true, messageId: `m${calls.length}` };
    },
    async edit(_chatId, messageId, text) {
      calls.push({ op: "edit", text });
      return { success: true, messageId };
    }
  };
}

async function deliver(adapter: PlatformAdapter, brain: GatewayBrain) {
  const runner = createGatewayRunner({ brain, authorize: () => true });
  return deliverStreaming({ adapter, runner, event });
}

describe("Unicode-safe gateway chunks", () => {
  it("moves a boundary pair intact to the next Telegram-sized chunk", () => {
    const prefix = "a".repeat(4095);
    const text = prefix + nonBmp;
    const chunks = chunkMessage(text, 4096);
    expect(chunks).toEqual([prefix, nonBmp]);
    expect(chunks.join("")).toBe(text);
    expectValidChunks(chunks, 4096);
  });

  it.each([2, 3, 4, 5, 7])("advances by the consumed length at ceiling %i", (limit) => {
    const text = `a${nonBmp.repeat(9)}bc${nonBmp}d`;
    const chunks = chunkMessage(text, limit);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((chunk) => chunk.length > 0)).toBe(true);
    expectValidChunks(chunks, limit);
  });

  it("preserves pairs that fit exactly or occur away from the boundary", () => {
    expect(chunkMessage(`ab${nonBmp}`, 4)).toEqual([`ab${nonBmp}`]);
    expect(chunkMessage(`${nonBmp}abcd`, 4)).toEqual([`${nonBmp}ab`, "cd"]);
    expect(chunkMessage(nonBmp, 2)).toEqual([nonBmp]);
  });

  it("retains ASCII, empty-reply and whole-line packing behavior", () => {
    expect(chunkMessage("abcdef", 3)).toEqual(["abc", "def"]);
    expect(chunkMessage("ab\ncd\nef", 5)).toEqual(["ab\ncd", "ef"]);
    expect(chunkMessage("", 4)).toEqual([""]);
    expect(chunkMessage("ab", 1)).toEqual(["a", "b"]);
    expect(chunkMessage(`ok\naaa${nonBmp}`, 4)).toEqual(["ok", "aaa", nonBmp]);
  });

  it("rejects an impossible one-unit ceiling instead of splitting a pair or looping", () => {
    expect(() => chunkMessage(nonBmp, 1)).toThrow(
      "A character cannot fit in a message. Set maxMessageLength to at least 2."
    );
  });
});

describe("Unicode-safe gateway delivery", () => {
  it("sends intact final chunks when the brain never streams", async () => {
    const calls: Call[] = [];
    const prefix = "a".repeat(4095);
    const text = prefix + nonBmp;
    const result = await deliver(recordingAdapter(calls), { async runTurn() { return text; } });
    expect(result.delivered).toBe(true);
    expect(calls).toEqual([{ op: "send", text: prefix }, { op: "send", text: nonBmp }]);
    expectValidChunks(calls.map((call) => call.text), 4096);
  });

  it.each(["", "a"])("uses safe prefixes for both live sends and edits after formatting '%s'", async (formatPrefix) => {
    const calls: Call[] = [];
    const first = "x".repeat(4095 - formatPrefix.length);
    const second = "y".repeat(4095 - formatPrefix.length);
    const adapter: PlatformAdapter = {
      ...recordingAdapter(calls),
      formatMessage(text) { return formatPrefix + text; }
    };
    const result = await deliver(adapter, {
      async runTurn({ onProgress }) {
        onProgress?.(first + nonBmp);
        onProgress?.(second + nonBmp);
        return "done";
      }
    });
    expect(result.delivered).toBe(true);
    expect(calls).toEqual([
      { op: "send", text: formatPrefix + first },
      { op: "edit", text: formatPrefix + second },
      { op: "edit", text: formatPrefix + "done" }
    ]);
    expectValidChunks(calls.map((call) => call.text), 4096);
  });

  it.each([false, true])("keeps final chunks intact when final editing fails: %s", async (editFails) => {
    const calls: Call[] = [];
    const prefix = "a".repeat(4095);
    const text = prefix + nonBmp;
    const adapter: PlatformAdapter = {
      ...recordingAdapter(calls),
      async edit(_chatId, messageId, content) {
        calls.push({ op: "edit", text: content });
        return { success: !editFails, messageId };
      }
    };
    const result = await deliver(adapter, {
      async runTurn({ onProgress }) { onProgress?.("working"); return text; }
    });
    expect(result.delivered).toBe(true);
    const final = calls.slice(1);
    expect(final).toEqual(editFails
      ? [{ op: "edit", text: prefix }, { op: "send", text: prefix }, { op: "send", text: nonBmp }]
      : [{ op: "edit", text: prefix }, { op: "send", text: nonBmp }]);
    expectValidChunks(calls.map((call) => call.text), 4096);
  });

  it("does not send an empty preview when no complete pair fits", async () => {
    const calls: Call[] = [];
    const result = await deliver(recordingAdapter(calls, 1), {
      async runTurn({ onProgress }) { onProgress?.(nonBmp); return "x"; }
    });
    expect(result.delivered).toBe(true);
    expect(calls).toEqual([{ op: "send", text: "x" }]);
  });
});
