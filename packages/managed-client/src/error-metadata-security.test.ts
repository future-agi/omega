import { describe, expect, it } from "vitest";
import { OmegaApiError, OmegaClient, OmegaResponseValidationError } from "./client.js";

const secret = "opaque-submitted-credential";
describe("reflected credential redaction in error metadata", () => {
  for (const status of [200, 422]) {
    for (const source of ["body", "headers"]) {
      it(`${status} ${source} metadata cannot expose a submitted credential`, async () => {
        const body = source === "body" ? {
          request_id: `request-${secret}`,
          receipt: { auditEntryId: secret, hash: secret, previousHash: secret, recordedAt: secret }
        } : {};
        const headers = source === "headers" ? { "x-omega-request-id": secret, "x-omega-receipt": secret } : {};
        const client = new OmegaClient({ baseUrl: "http://127.0.0.1:9", fetch: async () => new Response(JSON.stringify(body), { status, headers }) });
        const error = await client.request({ method: "POST", path: "/fixture", body: { apiKey: secret },
          validateResponse: () => { throw new Error("invalid fixture"); }
        }).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(status === 200 ? OmegaResponseValidationError : OmegaApiError);
        expect(JSON.stringify(error)).not.toContain(secret);
        const metadata = error as OmegaApiError;
        expect(metadata.requestId).not.toContain(secret);
        expect(JSON.stringify(metadata.receipt)).not.toContain(secret);
      });
    }
  }
  it("keeps successful metadata captured before caller validation callbacks", async () => {
    const client = new OmegaClient({ baseUrl: "http://127.0.0.1:9", fetch: async () => new Response(JSON.stringify({ request_id: "original", receipt: { auditEntryId: "original" } })) });
    const result = await client.request({ method: "GET", path: "/fixture", validateResponseWithHttp: (value, response) => {
      const body = value as { request_id: string; receipt: { auditEntryId: string } };
      body.request_id = "validated";
      body.receipt.auditEntryId = "validated";
      response.headers.set("x-omega-request-id", "validated-header");
    } }).withResponse();
    expect(result.requestId).toBe("original");
    expect(result.receipt?.auditEntryId).toBe("original");
    expect(result.data).toEqual({ request_id: "validated", receipt: { auditEntryId: "validated" } });
  });
  it("does not redact successful data or successful metadata", async () => {
    const client = new OmegaClient({ baseUrl: "http://127.0.0.1:9", fetch: async () => new Response(JSON.stringify({ value: secret, request_id: secret })) });
    const result = await client.request({ method: "POST", path: "/fixture", body: { apiKey: secret } }).withResponse();
    expect(result.data).toEqual({ value: secret, request_id: secret });
    expect(result.requestId).toBe(secret);
  });
});
