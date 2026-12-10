import { describe, expect, it } from "vitest";
import { TELEGRAM_ALLOWED_UPDATES, pollTelegramOnce } from "./telegram.js";

describe("Telegram allowed updates", () => {
  it("are the update kinds the adapter decodes: messages only", () => {
    expect([...TELEGRAM_ALLOWED_UPDATES]).toEqual(["message"]);
  });

  it("are what the poller asks getUpdates for", async () => {
    const urls: string[] = [];
    await pollTelegramOnce({ botToken: "t", offset: 0, timeoutSec: 0, fetch: (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ ok: true, result: [] }));
    }) as unknown as typeof fetch }, async () => {});
    expect(new URL(urls[0]!).searchParams.get("allowed_updates")).toBe(JSON.stringify(TELEGRAM_ALLOWED_UPDATES));
  });
});
