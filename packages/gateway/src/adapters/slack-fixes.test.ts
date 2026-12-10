import { describe, expect, it } from "vitest";
import { createSlackAdapter } from "./slack.js";

function fixture(reply: (method: string) => Response) {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const transport: typeof fetch = async (url, init) => {
    const method = String(url).replace("https://slack.com/api/", "");
    calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return reply(method);
  };
  return { calls, adapter: createSlackAdapter({ botToken: "xoxb-fixture", fetch: transport }) };
}
const TS = "1700000000.000200";

describe("Slack adapter stop and delete", () => {
  it("stopStream sends markdown_text only when a tail is given", async () => {
    const { calls, adapter } = fixture(() => Response.json({ ok: true }));
    expect(await adapter.stopStream("C0FIXTURE", TS, " costs less")).toEqual({ success: true, messageId: TS });
    expect(await adapter.stopStream("C0FIXTURE", TS)).toEqual({ success: true, messageId: TS });
    expect(calls.map(c => c.method)).toEqual(["chat.stopStream", "chat.stopStream"]);
    expect(calls[0]?.body).toEqual({ channel: "C0FIXTURE", ts: TS, markdown_text: " costs less" });
    expect(calls[1]?.body).toEqual({ channel: "C0FIXTURE", ts: TS });
  });

  it("deleteMessage posts chat.delete with channel and ts and returns the result", async () => {
    const { calls, adapter } = fixture(() => Response.json({ ok: true, channel: "C0FIXTURE", ts: TS }));
    expect(await adapter.deleteMessage("C0FIXTURE", TS)).toEqual({ success: true, messageId: TS });
    expect(calls).toEqual([{ method: "chat.delete", body: { channel: "C0FIXTURE", ts: TS } }]);
  });

  it("deleteMessage reports a refusal", async () => {
    const { adapter } = fixture(() => Response.json({ ok: false, error: "cant_delete_message" }));
    expect(await adapter.deleteMessage("C0FIXTURE", TS)).toMatchObject({ success: false, error: "cant_delete_message" });
  });
});
