import { describe, expect, it } from "vitest";
import { createTeamsAdapter } from "./teams.js";

const SERVICE = "https://smba.trafficmanager.net/emea/";

function fixture(reply: (method: string, n: number) => Response) {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | undefined; auth: string | null }> = [];
  let tokens = 0, n = 0;
  const transport: typeof fetch = async (url, init) => {
    if (String(url).includes("/oauth2/v2.0/token")) { tokens++; return Response.json({ access_token: `fixture-access-${tokens}`, expires_in: 3600, token_type: "Bearer" }); }
    calls.push({ method: String(init?.method), url: String(url), body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined, auth: new Headers(init?.headers).get("authorization") });
    return reply(String(init?.method), n++);
  };
  const adapter = createTeamsAdapter({ appId: "fixture-app", appPassword: "fixture-password", serviceUrl: SERVICE, fetch: transport });
  return { calls, adapter, tokens: () => tokens };
}

describe("Teams stream adapter methods", () => {
  it("streamActivity posts to the conversation activities path and returns the 201 id; a 202 empty body is success", async () => {
    const f = fixture((_m, n) => n === 0 ? Response.json({ id: "stream-1" }, { status: 201 }) : new Response(null, { status: 202 }));
    const body = { type: "typing", replyToId: "act-1", text: "Plan A", entities: [{ type: "streaminfo", streamType: "streaming", streamSequence: 1 }] };
    expect(await f.adapter.streamActivity("a:fixture", body)).toEqual({ success: true, messageId: "stream-1" });
    expect(await f.adapter.streamActivity("a:fixture", { ...body, text: "Plan A costs less" })).toEqual({ success: true });
    expect(f.calls[0]).toMatchObject({ method: "POST", url: `${SERVICE}v3/conversations/a%3Afixture/activities`, auth: "Bearer fixture-access-1", body });
    expect(f.calls).toHaveLength(2);
  });

  it("streamActivity resets the token on 401, marks throttles retryable and refusals final", async () => {
    const f = fixture((_m, n) => n === 0 ? new Response(null, { status: 401 }) : n === 1 ? new Response(null, { status: 429, headers: { "retry-after": "2" } }) : new Response(null, { status: 403 }));
    expect(await f.adapter.streamActivity("a:fixture", { type: "typing" })).toMatchObject({ success: false, retryable: false });
    expect(await f.adapter.streamActivity("a:fixture", { type: "typing" })).toMatchObject({ success: false, retryable: true, retryAfterMs: 2000 });
    expect(f.tokens()).toBe(2);
    expect(await f.adapter.streamActivity("a:fixture", { type: "typing" })).toMatchObject({ success: false, retryable: false });
  });

  it("remove sends a DELETE of the activity with no body and reports a refusal without throwing", async () => {
    const f = fixture((_m, n) => n === 0 ? new Response(null, { status: 200 }) : new Response(null, { status: 403 }));
    expect(await f.adapter.remove("a:fixture", "stream-1")).toEqual({ success: true, messageId: "stream-1" });
    expect(f.calls[0]).toMatchObject({ method: "DELETE", url: `${SERVICE}v3/conversations/a%3Afixture/activities/stream-1`, body: undefined, auth: "Bearer fixture-access-1" });
    expect(await f.adapter.remove("a:fixture", "stream-1")).toMatchObject({ success: false, retryable: false });
  });

  it("edit puts the activity text", async () => {
    const f = fixture(() => Response.json({ id: "stream-1" }));
    expect(await f.adapter.edit("a:fixture", "stream-1", "Plan A costs less than plan B.")).toEqual({ success: true, messageId: "stream-1" });
    expect(f.calls[0]).toMatchObject({ method: "PUT", url: `${SERVICE}v3/conversations/a%3Afixture/activities/stream-1`,
      body: { type: "message", id: "stream-1", text: "Plan A costs less than plan B." } });
  });
});
