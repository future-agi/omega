import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createOmegaGoogleSpeechProvider } from "./speech-google.js";
import { createServiceAccountTokenSource, type ServiceAccount } from "./vertex-auth.js";

// A service-account token exchange that Google refuses: the error carries the token endpoint's body, screened
// for the key's own text, the client e-mail and secret shapes, then cut to 500 characters like a speech error.

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

const TOKEN_URI = "https://oauth2.test/token";
const sa: ServiceAccount = { client_email: "speech-c67@proj-nt1a.iam.gserviceaccount.com", private_key: privateKey, token_uri: TOKEN_URI };
const KEY_SHAPED = `ghp_${"N7tQ2wXr9Lk".repeat(3)}abc`;
const PREFIX = "vertex token exchange failed: 400 ";
const MARKER = " [truncated]";
/** The one action a refused key's error ends with (vertex-auth.ts vertexTokenExchangeFix). */
const FIX = " Google refused this service-account key (deleted, disabled or not a real key). Fix: create a new key with `gcloud iam service-accounts keys create` and use that key file in place of this one.";

/** The private key's body lines (base64, 64 characters each), without the BEGIN and END lines. */
const keyBodyLines = privateKey.split("\n").filter((line) => line.length > 0 && !line.startsWith("-----"));

/** A token endpoint that refuses every exchange with `body`; a successful speech endpoint behind it. */
function refusingTokenEndpoint(body: string | (() => Promise<string>), status = 400) {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url === TOKEN_URI) {
      if (typeof body === "string") return new Response(body, { status });
      return { ok: false, status, headers: new Headers(), text: body } as unknown as Response;
    }
    return Response.json({ audioContent: Buffer.from("mp3").toString("base64") });
  }) as typeof fetch;
  return { urls, fetchImpl };
}

/** Google's JSON error with the key echoed (JSON-escaped, as a JSON body carries it), a key-shaped string and padding. */
const leakyBody = (): string =>
  JSON.stringify({
    error: "invalid_grant",
    error_description: `bad key ${privateKey} for ${sa.client_email}`,
    detail: KEY_SHAPED,
    pad: "p".repeat(2000)
  });

/** The same, with the PEM text raw (unescaped) in a plain-text body. */
const rawLeakyBody = (): string => `invalid_grant: ${privateKey}\nkey ${KEY_SHAPED} account ${sa.client_email}\n${"p".repeat(2000)}`;

async function exchangeError(body: string | (() => Promise<string>), status = 400): Promise<Error> {
  const { fetchImpl } = refusingTokenEndpoint(body, status);
  const caught = await createServiceAccountTokenSource(sa, { fetch: fetchImpl, now: () => 1_000_000_000_000 })().then(
    () => undefined,
    (error: unknown) => error
  );
  expect(caught).toBeInstanceOf(Error);
  return caught as Error;
}

async function speechError(body: string): Promise<Error> {
  const { fetchImpl, urls } = refusingTokenEndpoint(body);
  const provider = createOmegaGoogleSpeechProvider({ project: "p", serviceAccount: sa, fetch: fetchImpl });
  const caught = await provider.synthesize({ text: "a" }).then(
    () => undefined,
    (error: unknown) => error
  );
  expect(urls).toEqual([TOKEN_URI]);
  expect(caught).toBeInstanceOf(Error);
  return caught as Error;
}

function expectNoKeyText(message: string): void {
  for (const line of keyBodyLines) {
    for (let at = 0; at + 16 <= line.length; at += 16) expect(message).not.toContain(line.slice(at, at + 16));
  }
  expect(message).not.toContain("PRIVATE KEY-----\\n");
}

describe("a refused service-account token exchange is screened and cut", () => {
  it("NT1A-RED-1: the key's own text in a JSON body does not reach the message", async () => {
    expectNoKeyText((await exchangeError(leakyBody())).message);
  });

  it("NT1A-RED-2: the key's own text in a plain-text body does not reach the message", async () => {
    expectNoKeyText((await exchangeError(rawLeakyBody())).message);
  });

  it("NT1A-RED-3: a key-shaped string and the client e-mail do not reach the message", async () => {
    const message = (await exchangeError(leakyBody())).message;
    expect(message).not.toContain(KEY_SHAPED);
    expect(message).not.toContain(sa.client_email);
  });

  it("NT1A-RED-4: the body is cut to 500 characters and marked [truncated]", async () => {
    const message = (await exchangeError(leakyBody())).message;
    expect(message.startsWith(PREFIX)).toBe(true);
    expect(message.endsWith(MARKER + FIX)).toBe(true);
    expect(message.length).toBeLessThanOrEqual(PREFIX.length + 500 + MARKER.length + FIX.length);
  });

  it("NT1A-RED-5: Google speech built from a serviceAccount throws the screened, cut exchange error", async () => {
    const error = await speechError(leakyBody());
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expectNoKeyText(error.message);
    expect(error.message).not.toContain(KEY_SHAPED);
    expect(error.message).not.toContain(sa.client_email);
    expect(error.message.startsWith(PREFIX)).toBe(true);
    expect(error.message.length).toBeLessThanOrEqual(PREFIX.length + 500 + MARKER.length + FIX.length);
  });

  it("NT1A-RED-6: an unreadable body gives a fixed text and keeps the status for the retry", async () => {
    const error = await exchangeError(async () => {
      throw new Error(`stream broke near ${privateKey}`);
    }, 503);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as ModelProviderHttpError).status).toBe(503);
    expect(error.message).toBe("vertex token exchange failed: 503 <unreadable> Google's token endpoint did not take the request; run again in a minute.");
  });
});

describe("controls", () => {
  it("NT1A-CTL-1: Google's short invalid_grant body reaches the message unchanged", async () => {
    const body = '{"error":"invalid_grant","error_description":"Invalid grant: account not found"}';
    const error = await exchangeError(body);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as ModelProviderHttpError).status).toBe(400);
    expect(error.message).toBe(`${PREFIX}${body}${FIX}`);
  });

  it("NT1A-CTL-2: a successful exchange returns the access token and speech sends it", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === TOKEN_URI) return Response.json({ access_token: "ya29.nt1a-ok", expires_in: 3600 });
      seen.push(String((init?.headers as Record<string, string>).authorization));
      return Response.json({ audioContent: Buffer.from("mp3").toString("base64") });
    }) as typeof fetch;
    expect(await createServiceAccountTokenSource(sa, { fetch: fetchImpl })()).toBe("ya29.nt1a-ok");
    const provider = createOmegaGoogleSpeechProvider({ project: "p", serviceAccount: sa, fetch: fetchImpl });
    const result = await provider.synthesize({ text: "a" });
    expect(Buffer.from(result.audio).toString()).toBe("mp3");
    expect(seen).toEqual(["Bearer ya29.nt1a-ok"]);
  });

  it("NT1A-CTL-3: a speech API error is screened for the access token and cut as before", async () => {
    const token = `ya29.c67-fake-${"Q".repeat(24)}`;
    const fetchImpl = (async () => new Response(`${token}${"x".repeat(5000)}`, { status: 403 })) as typeof fetch;
    const provider = createOmegaGoogleSpeechProvider({ project: "p", tokenSource: async () => token, fetch: fetchImpl });
    const message = await provider.synthesize({ text: "a" }).then(
      () => "",
      (error: unknown) => (error as Error).message
    );
    const prefix = "Speech provider google-speech synthesize failed: 403 ";
    expect(message.startsWith(prefix)).toBe(true);
    expect(message).not.toContain(token);
    expect(message.endsWith(MARKER)).toBe(true);
    expect(message.length).toBeLessThanOrEqual(prefix.length + 500 + MARKER.length);
  });
});
