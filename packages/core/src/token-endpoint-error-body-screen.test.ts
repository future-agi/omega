/**
 * Token endpoint error bodies (IBM Cloud IAM for watsonx, SAP AI Core OAuth) must not echo the request's own
 * secret (API key / client secret) into the thrown message, in any spelling, and the body part is cut.
 * Imports only modules that exist before the screening fix, so each RED case fails by assertion there.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { createIbmIamTokenSource } from "./watsonx-iam.js";
import { createSapAiCoreTokenSource } from "./sap-ai-core-auth.js";

const IAM_URL = "https://iam.test/identity/token";
const IAM_PREFIX = "Model provider watsonx:m failed to get an IBM Cloud IAM token: ";
const SAP_PREFIX = "Model provider sap-ai-core:m failed to get an SAP AI Core OAuth token: ";
const BODY_LIMIT = 500;
const TRUNCATED = " [truncated]";

// Realistic secrets with characters whose percent / form spellings differ from the raw value.
// The API key is built at run time, so no secret-shaped literal is committed. The fixed "+/aZ" fragment
// and the single "=" pad of 26 random bytes (36 characters) keep "+", "/" and "=" in it on every run;
// 40 base64 characters in all, as before, with letters of both cases.
const API_KEY = `+/aZ${randomBytes(26).toString("base64")}`;
const CLIENT_SECRET = "a1B2c3D4-e5F6$g7H8i9J0+kLmN/oPqR=sT";
const SERVICE_KEY = {
  clientid: "sb-omega!b1|aicore!b540",
  clientsecret: CLIENT_SECRET,
  url: "https://omega.authentication.eu10.hana.ondemand.com",
  serviceurls: { AI_API_URL: "https://api.ai.test" }
};
const PADDING = "pad ".repeat(500); // 2000 chars

function formSpelling(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

interface Seen { url: string; body: string }

function answering(status: number, body: string, seen: Seen[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), body: String(init?.body ?? "") });
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function iamSource(fetchImpl: typeof fetch, apiKey = API_KEY) {
  return createIbmIamTokenSource({ apiKey, providerId: "watsonx:m", fetch: fetchImpl, tokenUrl: IAM_URL, timeoutMs: 0 });
}

function sapSource(fetchImpl: typeof fetch, serviceKey = SERVICE_KEY) {
  return createSapAiCoreTokenSource({ serviceKey, providerId: "sap-ai-core:m", fetch: fetchImpl, timeoutMs: 0 });
}

async function failure(work: Promise<unknown>): Promise<Error & { status?: number }> {
  try {
    await work;
  } catch (error) {
    return error as Error & { status?: number };
  }
  throw new Error("expected the token exchange to fail");
}

function expectScreened(error: Error & { status?: number }, prefix: string, status: number, secret: string): void {
  expect(error.status).toBe(status);
  expect(error.message.startsWith(`${prefix}${status} `)).toBe(true);
  const folded = error.message.toLowerCase();
  const php = secret.replaceAll("/", "\\/");
  const go = secret.replace(/[^A-Za-z0-9]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  for (const spelling of [secret, encodeURIComponent(secret), formSpelling(secret), JSON.stringify(secret).slice(1, -1), php, go]) {
    expect(folded).not.toContain(spelling.toLowerCase());
  }
  const body = error.message.slice(`${prefix}${status} `.length);
  expect(body.length).toBeLessThanOrEqual(BODY_LIMIT + TRUNCATED.length);
  if (body.length > BODY_LIMIT) expect(body.endsWith(TRUNCATED)).toBe(true);
}

function echoBodies(secret: string, field: string): Record<string, string> {
  return {
    raw: `${JSON.stringify({ error: "invalid_client", [field]: secret })}${PADDING}${secret}`,
    "JSON-escaped in a JSON string": `${JSON.stringify({ error: "invalid_request", detail: JSON.stringify({ [field]: secret }) })}${PADDING}`,
    "form-encoded": `invalid request body: grant_type=x&${field}=${formSpelling(secret)}${PADDING}${formSpelling(secret)}`,
    "percent-encoded, lower-case hex": `bad ${field}: ${encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())}${PADDING}`,
    "upper case": `{"error":"invalid_client","${field}":"${secret.toUpperCase()}"}${PADDING}`,
    "lower case": `${PADDING}{"error":"invalid_client","${field}":"${secret.toLowerCase()}"}`,
    // PHP json_encode escapes "/" as "\/"; Go's encoding/json escapes "&", "<", ">" (here every non-alphanumeric) as \u00XX.
    "PHP JSON (\\/)": `{"error":"invalid_client","${field}":"${secret.replaceAll("/", "\\/")}"}${PADDING}`,
    "Go JSON (\\u00XX)": `{"error":"invalid_client","${field}":"${secret.replace(/[^A-Za-z0-9]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}"}${PADDING}`
  };
}

describe("IBM Cloud IAM token endpoint error body", () => {
  for (const [name, body] of Object.entries(echoBodies(API_KEY, "apikey"))) {
    it(`RED: a 400 body echoing the API key (${name}) plus 2000 chars of padding is screened and cut`, async () => {
      const error = await failure(iamSource(answering(400, body)).get());
      expectScreened(error, IAM_PREFIX, 400, API_KEY);
    });
  }

  it("RED: a 401 body echoing the API key raw is screened and cut", async () => {
    const error = await failure(iamSource(answering(401, `${API_KEY} ${PADDING}`)).get());
    expectScreened(error, IAM_PREFIX, 401, API_KEY);
  });

  it("control: a plain error body passes through unchanged", async () => {
    const plain = "{\"errorCode\":\"BXNIM0415E\",\"errorMessage\":\"Provided API key could not be found.\"}";
    const error = await failure(iamSource(answering(400, plain), "bad").get());
    expect(error.message).toBe(`${IAM_PREFIX}400 ${plain}`);
    expect(error.status).toBe(400);
    const again = await failure(iamSource(answering(400, plain)).get());
    expect(again.message).toBe(`${IAM_PREFIX}400 ${plain}`);
  });

  it("control: a successful exchange sends the key and returns the token", async () => {
    const seen: Seen[] = [];
    const source = iamSource(answering(200, JSON.stringify({ access_token: "iam-access-1", expires_in: 3600 }), seen));
    expect(await source.get()).toBe("iam-access-1");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(IAM_URL);
    expect(new URLSearchParams(seen[0]!.body).get("apikey")).toBe(API_KEY);
  });
});

describe("SAP AI Core OAuth token endpoint error body", () => {
  for (const [name, body] of Object.entries(echoBodies(CLIENT_SECRET, "client_secret"))) {
    it(`RED: a 401 body echoing the client secret (${name}) plus 2000 chars of padding is screened and cut`, async () => {
      const error = await failure(sapSource(answering(401, body)).get());
      expectScreened(error, SAP_PREFIX, 401, CLIENT_SECRET);
    });
  }

  it("RED: a 400 body echoing the client secret raw is screened and cut", async () => {
    const error = await failure(sapSource(answering(400, `client_secret ${CLIENT_SECRET} rejected. ${PADDING}`)).get());
    expectScreened(error, SAP_PREFIX, 400, CLIENT_SECRET);
  });

  it("control: a plain error body passes through unchanged", async () => {
    const plain = "{\"error\":\"unauthorized\",\"error_description\":\"Bad credentials\"}";
    const error = await failure(sapSource(answering(401, plain), { ...SERVICE_KEY, clientsecret: "client-secret-1" }).get());
    expect(error.message).toBe(`${SAP_PREFIX}401 ${plain}`);
    expect(error.status).toBe(401);
    const again = await failure(sapSource(answering(401, plain)).get());
    expect(again.message).toBe(`${SAP_PREFIX}401 ${plain}`);
  });

  it("control: a successful exchange sends the client credentials and returns the token", async () => {
    const seen: Seen[] = [];
    const source = sapSource(answering(200, JSON.stringify({ access_token: "sap-access-1", expires_in: 43199 }), seen));
    expect(await source.get()).toBe("sap-access-1");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${SERVICE_KEY.url}/oauth/token`);
    const form = new URLSearchParams(seen[0]!.body);
    expect(form.get("client_secret")).toBe(CLIENT_SECRET);
    expect(form.get("client_id")).toBe(SERVICE_KEY.clientid);
  });
});
