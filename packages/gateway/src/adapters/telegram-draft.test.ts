import { describe, expect, it } from "vitest";
import { createTelegramAdapter } from "./telegram.js";
import type { PlatformAdapter, SendResult } from "../types.js";

const BOT = "123:ABC";
type Draft = (chatId: string, draftId: number, text: string, options?: { threadId?: string }) => Promise<SendResult>;
function adapterWith(answer: () => Response, calls: Array<{ url: string; body: Record<string, unknown> }>) {
  const fake = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return answer();
  }) as unknown as typeof fetch;
  return createTelegramAdapter({ botToken: BOT, fetch: fake }) as PlatformAdapter & { draft?: Draft };
}

// https://core.telegram.org/bots/api#sendmessagedraft: a draft is a partial message shown while it is written; the result is true.
describe("Telegram adapter draft", () => {
  it("posts sendMessageDraft with chat_id, a numeric draft_id and the text, and reports success on result true", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = adapterWith(() => Response.json({ ok: true, result: true }), calls);
    expect(adapter.draft, "adapter.draft(chatId, draftId, text) must exist").toBeTypeOf("function");
    const result = await adapter.draft!("555", 4242, "Plan A costs");
    expect(calls).toEqual([{ url: `https://api.telegram.org/bot${BOT}/sendMessageDraft`, body: { chat_id: "555", draft_id: 4242, text: "Plan A costs" } }]);
    expect(result.success).toBe(true);
  });
  it("adds message_thread_id as a number when the draft is in a topic", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = adapterWith(() => Response.json({ ok: true, result: true }), calls);
    expect(adapter.draft, "adapter.draft must exist").toBeTypeOf("function");
    await adapter.draft!("555", 7, "Thinking…", { threadId: "10" });
    expect(calls[0]!.body).toEqual({ chat_id: "555", draft_id: 7, text: "Thinking…", message_thread_id: 10 });
  });
  it("maps a 429 to a retryable result that carries the stated wait in milliseconds", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = adapterWith(() => Response.json({ ok: false, error_code: 429, description: "Too Many Requests: retry after 3", parameters: { retry_after: 3 } }, { status: 429 }), calls);
    expect(adapter.draft, "adapter.draft must exist").toBeTypeOf("function");
    const result = await adapter.draft!("555", 7, "text");
    expect(result).toEqual({ success: false, error: "Too Many Requests: retry after 3", retryable: true, retryAfterMs: 3_000 });
  });
  it("maps a refusal to success false, not retryable, with the description", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = adapterWith(() => Response.json({ ok: false, error_code: 400, description: "Bad Request: draft can't be used here" }, { status: 400 }), calls);
    expect(adapter.draft, "adapter.draft must exist").toBeTypeOf("function");
    const result = await adapter.draft!("555", 7, "text");
    expect(result.success).toBe(false); expect(result.retryable).toBe(false); expect(result.error).toBe("Bad Request: draft can't be used here");
    expect(result.retryAfterMs).toBeUndefined();
  });
  it("reports a transport failure as retryable without the bot token", async () => {
    const adapter = createTelegramAdapter({ botToken: BOT, fetch: (async () => { throw new Error(`connect failed for https://api.telegram.org/bot${BOT}/sendMessageDraft`); }) as unknown as typeof fetch }) as PlatformAdapter & { draft?: Draft };
    expect(adapter.draft, "adapter.draft must exist").toBeTypeOf("function");
    const result = await adapter.draft!("555", 7, "text");
    expect(result.success).toBe(false); expect(result.retryable).toBe(true); expect(String(result.error)).not.toContain(BOT);
  });
});
