import { describe, expect, it } from "vitest";
import { createTelegramAdapter } from "./telegram.js";

function recordingAdapter() {
  const bodies: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), {
      headers: { "content-type": "application/json" }
    });
  };
  return { adapter: createTelegramAdapter({ botToken: "test-bot", fetch }), bodies };
}

describe("Telegram outbound topic routing", () => {
  it.each([undefined, "1000"])("sends to the explicit topic with replyTo=%s", async (replyTo) => {
    const { adapter, bodies } = recordingAdapter();

    const result = await adapter.send("-1001234567890", "topic answer", replyTo, { threadId: "42" });

    expect(result).toEqual({ success: true, messageId: "99" });
    expect(bodies).toEqual([{
      chat_id: "-1001234567890",
      text: "topic answer",
      message_thread_id: 42,
      ...(replyTo !== undefined ? { reply_parameters: { message_id: 1000 } } : {})
    }]);
  });

  it.each([undefined, {}])("omits the topic when options=%j", async (options) => {
    const { adapter, bodies } = recordingAdapter();

    await adapter.send("555", "ordinary reply", "1000", options);

    expect(bodies).toEqual([{
      chat_id: "555",
      text: "ordinary reply",
      reply_parameters: { message_id: 1000 }
    }]);
  });
});
