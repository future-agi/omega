import { describe, expect, it } from "vitest";
import { createTelegramAdapter } from "./telegram.js";
import type { PlatformAdapter } from "../types.js";

const BOT = "123:ABC";
type Del = (chatId: string, messageId: string) => Promise<{ success: boolean; error?: string }>;
function adapterWith(json: unknown, calls: Array<{ url: string; body: Record<string, unknown> }>) {
  const fake = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(json), { status: (json as { ok?: boolean }).ok === false ? 400 : 200 });
  }) as unknown as typeof fetch;
  return createTelegramAdapter({ botToken: BOT, fetch: fake }) as PlatformAdapter & { delete?: Del };
}

describe("Telegram adapter delete", () => {
  it("posts deleteMessage with a numeric message_id and reports success", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = adapterWith({ ok: true, result: true }, calls);
    expect(adapter.delete, "adapter.delete(chatId, messageId) must exist").toBeTypeOf("function");
    const result = await adapter.delete!("555", "900");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.telegram.org/bot${BOT}/deleteMessage`);
    expect(calls[0]!.body).toEqual({ chat_id: "555", message_id: 900 });
    expect(result.success).toBe(true);
  });
  it("returns success false with the error when Telegram refuses the delete", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = adapterWith({ ok: false, description: "Bad Request: message can't be deleted" }, calls);
    expect(adapter.delete, "adapter.delete(chatId, messageId) must exist").toBeTypeOf("function");
    const result = await adapter.delete!("555", "900");
    expect(result.success).toBe(false);
    expect(result.error).toBe("Bad Request: message can't be deleted");
  });
});

describe("Telegram adapter silent send", () => {
  // https://core.telegram.org/bots/api#sendmessage: disable_notification sends the message silently.
  it("sends disable_notification true only when the silent option is set", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = adapterWith({ ok: true, result: { message_id: 7 } }, calls);
    await adapter.send("555", "draft", "141", { silent: true, threadId: "9" });
    await adapter.send("555", "final", "141");
    expect(calls[0]!.body).toMatchObject({ chat_id: "555", text: "draft", disable_notification: true, message_thread_id: 9 });
    expect("disable_notification" in calls[1]!.body).toBe(false);
  });
});

describe("Telegram adapter silent file", () => {
  it("sends a file with disable_notification only when the silent option is set", async () => {
    const forms: FormData[] = [];
    const fake = (async (_url: string, init?: RequestInit) => {
      forms.push(init?.body as FormData);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 8 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = createTelegramAdapter({ botToken: BOT, fetch: fake });
    const file = { filename: "chart.png", mimeType: "image/png", data: new Uint8Array([137, 80, 78, 71]) };
    await adapter.sendFile!("555", file, "141", { silent: true, threadId: "9" });
    await adapter.sendFile!("555", file, "141");
    expect(forms[0]!.get("disable_notification")).toBe("true");
    expect(forms[0]!.get("message_thread_id")).toBe("9");
    expect(forms[1]!.has("disable_notification")).toBe(false);
  });
});
