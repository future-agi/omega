// A reply's chunk count is a record, not a gate: a failed record never stops the later chunks.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SendResult } from "@omega/gateway";
import { ChannelInbox } from "./channel-inbox.js";
import { cutAtWord, markedIncomplete, recordReplyPreview, sendFinalOverPreview, sendReplyChunks, wholeWords } from "./channel-send.js";

afterEach(() => { vi.restoreAllMocks(); });
const input = { channel: "telegram" as const, installation: "installation-one", eventId: "event-one", threadKey: "thread-key", payload: { text: "question" } };

describe("sendReplyChunks", () => {
  it("sends every chunk when the progress record fails, and reports it once", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const inbox = new ChannelInbox(), item = inbox.admit(input), sent: string[] = [];
    vi.spyOn(inbox, "setCursor").mockImplementation(() => { throw new Error("database is locked"); });
    await sendReplyChunks({ inbox, item, platform: "Telegram", chunks: ["a", "b", "c"], signal: new AbortController().signal, fail: () => new Error("refused"),
      send: async (text): Promise<SendResult> => { sent.push(text); return { success: true }; } });
    expect(sent).toEqual(["a", "b", "c"]);
    expect(lines).toEqual(["omega serve: channel reply progress not recorded\n"]);
  });
});

describe("wholeWords and cutAtWord", () => {
  it("shows whole words only: a trailing partial word waits for the rest of it", () => {
    expect(wholeWords("The answer is because its")).toBe("The answer is because");
    expect(wholeWords("The answer is done.")).toBe("The answer is done.");
    expect(wholeWords("The answer is done ")).toBe("The answer is done");
    expect(wholeWords("Plan B pays f")).toBe("Plan B pays");
    expect(wholeWords("Hello")).toBe("");
  });
  it("keeps a long text without spaces, which only a script written without spaces gives", () => {
    const text = "あ".repeat(60);
    expect(wholeWords(text)).toBe(text);
  });
  it("cuts at a word and ends with an ellipsis, not inside a word or a surrogate pair", () => {
    expect(cutAtWord("alpha beta gamma delta", 14)).toBe("alpha beta…");
    expect(cutAtWord("alpha beta", 40)).toBe("alpha beta");
    const cut = cutAtWord("ab 😀😀😀😀😀😀", 6);
    expect(cut.endsWith("…")).toBe(true);
    expect(/[\uD800-\uDBFF]…$/.test(cut)).toBe(false);
  });
  it("keeps the shown text whole-worded under the incomplete line, and cuts it at a word when both do not fit", () => {
    const kept = markedIncomplete("The plan pays f", "failed", 4096);
    expect(kept.startsWith("The plan pays\n\n— ")).toBe(true);
    const cut = markedIncomplete("one two three four five six seven eight nine ten ".repeat(8), "empty", 160);
    expect(cut.length).toBeLessThanOrEqual(160);
    expect(/(one|two|three|four|five|six|seven|eight|nine|ten)…\n\n— /.test(cut)).toBe(true);
  });
});

describe("sendFinalOverPreview under a throttle", () => {
  const preview = { id: "900" };
  const setup = () => {
    const inbox = new ChannelInbox(), item = inbox.admit(input); recordReplyPreview(inbox, item, preview);
    return { inbox, item };
  };
  it("retries a throttled final edit up to five times, honouring Retry-After, before it gives up on the edit", async () => {
    const { inbox, item } = setup(); let edits = 0; const sent: string[] = [];
    await sendFinalOverPreview({ inbox, item, chunks: ["final"], signal: new AbortController().signal, fail: () => new Error("refused"),
      edit: async (): Promise<SendResult> => { edits += 1; return edits < 6 ? { success: false, retryable: true, retryAfterMs: 1 } : { success: true }; },
      send: async text => { sent.push(text); return { success: true }; } });
    expect(edits).toBe(6); expect(sent).toEqual([]);
  });
  it("sends the final as a new message and removes the draft when the edit is throttled for longer than 30 seconds", async () => {
    const { inbox, item } = setup(); let edits = 0; const sent: string[] = [], removed: string[] = [];
    const began = Date.now();
    await sendFinalOverPreview({ inbox, item, chunks: ["final"], signal: new AbortController().signal, fail: () => new Error("refused"),
      edit: async (): Promise<SendResult> => { edits += 1; return { success: false, retryable: true, retryAfterMs: 45_000 }; },
      send: async text => { sent.push(text); return { success: true }; }, remove: async p => { removed.push(p.id); } });
    expect(edits).toBe(1); expect(sent).toEqual(["final"]); expect(removed).toEqual(["900"]); expect(Date.now() - began).toBeLessThan(2_000);
  });
  it("retries a throttled final send up to five times", async () => {
    const inbox = new ChannelInbox(), item = inbox.admit({ ...input, eventId: "event-two" }); let sends = 0;
    await sendFinalOverPreview({ inbox, item, chunks: ["final"], signal: new AbortController().signal, fail: () => new Error("refused"),
      edit: async (): Promise<SendResult> => ({ success: false }),
      send: async (): Promise<SendResult> => { sends += 1; return sends < 6 ? { success: false, retryable: true, retryAfterMs: 1 } : { success: true }; } });
    expect(sends).toBe(6);
  });
});
