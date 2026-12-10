import { describe, expect, it } from "vitest";
import { parseStudioInterruptsResolveRequest, StudioProtocolError } from "./index.js";
import { resolveInterrupts, StudioClient } from "./client/index.js";

describe("batch interrupt protocol", () => {
  it("parses one or several existing decision shapes in request order", () => {
    const body = { resolutions: [{ interruptId: "wait", decision: "answer", answer: null }, { interruptId: "approval", decision: "reject", reason: "No" }] };
    expect(parseStudioInterruptsResolveRequest(body)).toEqual(body);
  });
  it.each([
    null, {}, { resolutions: [] }, { resolutions: [null] }, { resolutions: [{ decision: "approve" }] },
    { resolutions: [{ interruptId: "", decision: "approve" }] }, { resolutions: [{ interruptId: "x", decision: "other" }] },
    { resolutions: [{ interruptId: "x", decision: "approve", extra: true }] }, { resolutions: [], extra: true }
  ])("rejects malformed batch %j with invalid_request", (body) => {
    expect(() => parseStudioInterruptsResolveRequest(body)).toThrow(StudioProtocolError);
    try { parseStudioInterruptsResolveRequest(body); } catch (error) { expect(error).toMatchObject({ code: "invalid_request", status: 400 }); }
  });
  it("does not accept inherited resolutions or interrupt ids", () => {
    expect(() => parseStudioInterruptsResolveRequest(Object.create({ resolutions: [{ interruptId: "x", decision: "approve" }] }))).toThrow();
    const item = Object.assign(Object.create({ interruptId: "x" }), { decision: "approve" });
    expect(() => parseStudioInterruptsResolveRequest({ resolutions: [item] })).toThrow();
  });
  it("sends batch timing and replay options through both client entry points", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const client = new StudioClient({ baseUrl: "http://studio.invalid", token: "synthetic-token", fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ receipts: [] }), { status: 202, headers: { "content-type": "application/json" } });
    } });
    const body = { resolutions: [{ interruptId: "wait", decision: "answer" as const, answer: "yes" }] };
    const options = { background: true, idempotencyKey: "batch-key" };
    await resolveInterrupts(client, body, options);
    await client.resolveInterrupts(body, options);
    expect(calls).toHaveLength(2);
    for (const { url, init } of calls) {
      expect(url).toBe("http://studio.invalid/studio/v1/interrupts/resolve");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual(body);
      const headers = new Headers(init?.headers);
      expect(headers.get("prefer")).toBe("respond-async");
      expect(headers.get("idempotency-key")).toBe("batch-key");
      expect(headers.get("authorization")).toBe("Bearer synthetic-token");
    }
  });
});
