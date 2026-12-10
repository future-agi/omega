import { describe, expect, it } from "vitest";
import { createSlackAdapter } from "./slack.js";

function fixture(reply: (method: string) => Response) {
  const calls: Array<{ method: string; body: Record<string, unknown>; auth: string | null }> = [];
  const transport: typeof fetch = async (url, init) => {
    const method = String(url).replace("https://slack.com/api/", "");
    calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown>, auth: new Headers(init?.headers).get("authorization") });
    return reply(method);
  };
  return { calls, adapter: createSlackAdapter({ botToken: "xoxb-fixture", fetch: transport }) };
}

describe("Slack native streaming adapter methods", () => {
  it("startStream, appendStream and stopStream send markdown_text and return the message ts", async () => {
    const { calls, adapter } = fixture(method => Response.json(method === "chat.startStream" ? { ok: true, ts: "1700000000.000200" } : { ok: true }));
    const started = await adapter.startStream("C0FIXTURE", { thread_ts: "1700000000.000100", recipient_user_id: "U0FIXTURE", recipient_team_id: "T0FIXTURE", markdown_text: "Plan A" });
    expect(started).toEqual({ success: true, messageId: "1700000000.000200" });
    expect(await adapter.appendStream("C0FIXTURE", "1700000000.000200", " costs less")).toEqual({ success: true, messageId: "1700000000.000200" });
    expect(await adapter.stopStream("C0FIXTURE", "1700000000.000200")).toEqual({ success: true, messageId: "1700000000.000200" });
    expect(calls.map(c => c.method)).toEqual(["chat.startStream", "chat.appendStream", "chat.stopStream"]);
    expect(calls.every(c => c.auth === "Bearer xoxb-fixture")).toBe(true);
    expect(calls[0]?.body).toEqual({ channel: "C0FIXTURE", thread_ts: "1700000000.000100", recipient_user_id: "U0FIXTURE", recipient_team_id: "T0FIXTURE", markdown_text: "Plan A" });
    expect(calls[1]?.body).toEqual({ channel: "C0FIXTURE", ts: "1700000000.000200", markdown_text: " costs less" });
    expect(calls[2]?.body).toEqual({ channel: "C0FIXTURE", ts: "1700000000.000200" });
  });

  it("omits absent optional fields and reports refusals and throttles", async () => {
    const flat = fixture(() => Response.json({ ok: true, ts: "1.2" }));
    await flat.adapter.startStream("D0FIXTURE", { markdown_text: "Hi" });
    expect(flat.calls[0]?.body).toEqual({ channel: "D0FIXTURE", markdown_text: "Hi" });
    const refused = fixture(() => Response.json({ ok: false, error: "missing_scope" }));
    expect(await refused.adapter.startStream("C0FIXTURE", { markdown_text: "Hi" })).toMatchObject({ success: false, error: "missing_scope", retryable: false });
    const slow = fixture(() => Response.json({ ok: false, error: "ratelimited" }, { status: 429, headers: { "retry-after": "3" } }));
    expect(await slow.adapter.appendStream("C0FIXTURE", "1.2", "x")).toMatchObject({ success: false, retryable: true, retryAfterMs: 3000 });
  });
});
