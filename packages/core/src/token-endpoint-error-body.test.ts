import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  TOKEN_ERROR_BODY_LIMIT,
  TOKEN_ERROR_BODY_READ_LIMIT,
  TOKEN_ERROR_BODY_UNREADABLE,
  TOKEN_ERROR_BODY_WITHHELD,
  readTokenErrorBody,
  screenTokenErrorBody,
  screenedTokenErrorBody
} from "./token-endpoint-error-body.js";

// Built at run time, so no secret-shaped literal is committed: the fixed "+/aZ" fragment and the single "="
// pad of 26 random bytes keep "+", "/" and "=" (whose percent and form spellings differ) on every run;
// 40 base64 characters in all, with letters of both cases.
const SECRET = `+/aZ${randomBytes(26).toString("base64")}`;
const encoder = new TextEncoder();

function streamed(start: (controller: ReadableStreamDefaultController<Uint8Array>) => void, pull?: (controller: ReadableStreamDefaultController<Uint8Array>) => void | Promise<void>) {
  return new Response(new ReadableStream<Uint8Array>({ start, ...(pull !== undefined ? { pull } : {}) }), { status: 400 });
}

describe("token endpoint error body", () => {
  it("gives the constant text for a body that cannot be read", async () => {
    const broken = streamed((controller) => controller.error(new Error("socket reset")));
    expect(await readTokenErrorBody(broken)).toBeUndefined();
    const again = streamed((controller) => controller.error(new Error("socket reset")));
    expect(await screenedTokenErrorBody(again, [SECRET])).toBe(TOKEN_ERROR_BODY_UNREADABLE);
    expect(TOKEN_ERROR_BODY_UNREADABLE).toBe("[body unreadable]");
  });

  it("reads only up to the 64 KiB cap: a stream that would hang after the cap still completes", async () => {
    expect(TOKEN_ERROR_BODY_READ_LIMIT).toBe(64 * 1024);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("a".repeat(40 * 1024)));
        controller.enqueue(encoder.encode("b".repeat(40 * 1024)));
      },
      pull() {
        return new Promise<void>(() => undefined); // answers nothing more
      },
      cancel() {
        cancelled = true;
      }
    });
    const text = await readTokenErrorBody(new Response(body, { status: 400 }));
    expect(text).toHaveLength(TOKEN_ERROR_BODY_READ_LIMIT);
    expect(text).toBe(`${"a".repeat(40 * 1024)}${"b".repeat(24 * 1024)}`);
    await Promise.resolve();
    expect(cancelled).toBe(true);
  });

  it("reads only up to the cap: a stream that would error after the cap still completes", async () => {
    let pulls = 0;
    const response = streamed(() => undefined, (controller) => {
      pulls += 1;
      if (pulls <= 2) controller.enqueue(encoder.encode("x".repeat(32 * 1024)));
      else controller.error(new Error("must not be read"));
    });
    expect(await readTokenErrorBody(response)).toHaveLength(TOKEN_ERROR_BODY_READ_LIMIT);
  });

  it("does not echo a secret that sits after the first 64 KiB of a large body", async () => {
    const large = `${"q ".repeat(TOKEN_ERROR_BODY_READ_LIMIT / 2 + 5)}${SECRET}`;
    const out = await screenedTokenErrorBody(new Response(large, { status: 400 }), [SECRET]);
    expect(out).not.toContain(SECRET);
    expect(out).toBe(`${"q ".repeat(TOKEN_ERROR_BODY_LIMIT / 2)} [truncated]`);
  });

  it("withholds the whole body when a short (under 8 chars) secret value is present", () => {
    expect(screenTokenErrorBody("{\"error\":\"invalid apikey k3Y!9z\"}", ["k3Y!9z"])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    expect(screenTokenErrorBody("{\"error\":\"invalid apikey K3Y!9Z\"}", ["k3Y!9z"])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    expect(screenTokenErrorBody("rejected: k3Y%219z", ["k3Y!9z"])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    // Next to a secret-like name the shape rule masks it in place; either way the value is gone.
    expect(screenTokenErrorBody("apikey=k3Y%219z", ["k3Y!9z"]).toLowerCase()).not.toContain("k3y%219z");
    expect(TOKEN_ERROR_BODY_WITHHELD).toBe("[body withheld]");
  });

  it("masks every spelling of a long secret value and withholds an other-case echo", () => {
    for (const body of [
      `{"apikey":"${SECRET}"}`,
      `apikey=${new URLSearchParams({ v: SECRET }).toString().slice(2)}`,
      `apikey=${encodeURIComponent(SECRET).toLowerCase()}`,
      JSON.stringify({ detail: JSON.stringify({ apikey: SECRET }) })
    ]) {
      const out = screenTokenErrorBody(body, [SECRET]);
      expect(out.toLowerCase()).not.toContain(SECRET.toLowerCase());
      expect(out.toLowerCase()).not.toContain(encodeURIComponent(SECRET).toLowerCase());
    }
    expect(screenTokenErrorBody(`{"detail":"rejected ${SECRET.toUpperCase()}"}`, [SECRET])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    expect(screenTokenErrorBody(`{"apikey":"${SECRET.toUpperCase()}"}`, [SECRET]).toLowerCase()).not.toContain(SECRET.toLowerCase());
  });

  it("masks secret shapes the request did not send", () => {
    const anthropic = `sk-ant-api03-${"Ab3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5kL7nP9rS1uV3xY5zA7cE9gI1kM3oQ5sU7wY9aC1eG3iK5mO7qS9uW1yA3cE5gI7k"}-AbCdEfGhAA`;
    const out = screenTokenErrorBody(`{"error":"leaked ${anthropic}"}`, [SECRET]);
    expect(out).not.toContain(anthropic);
    expect(out).not.toContain("api03-Ab3dE5gH7jK9");

    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
      "MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu",
      "-----END PRIVATE KEY-----"
    ].join("\n");
    const screened = screenTokenErrorBody(`key: ${pem}`, []);
    expect(screened).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj");
    expect(screened).not.toContain("MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu");
  });

  it("leaves a body with no secret unchanged, and cuts only past the limit", async () => {
    const plain = "{\"errorCode\":\"BXNIM0415E\",\"errorMessage\":\"Provided API key could not be found.\"}";
    expect(screenTokenErrorBody(plain, [SECRET])).toBe(plain);
    expect(await screenedTokenErrorBody(new Response(plain, { status: 400 }), [SECRET])).toBe(plain);
    const exact = "e".repeat(TOKEN_ERROR_BODY_LIMIT);
    expect(await screenedTokenErrorBody(new Response(exact, { status: 400 }), [SECRET])).toBe(exact);
    expect(await screenedTokenErrorBody(new Response(`${exact}f`, { status: 400 }), [SECRET])).toBe(" [truncated]"); // one token, cut
    expect(await screenedTokenErrorBody(new Response("", { status: 401 }), [SECRET])).toBe("");
  });
});

describe("echoed values in other encoders' escapes (adversarial review)", () => {
  const slashy = "1//0gAbCdEfGhIjKlMnOp-QrStUvWxYz";
  const amp = "Ab+cd/ef$gh=ij&kl<mn>";
  const strict = "ab+cd/ef gh*!(x)~";
  const leaks = (out: string, value: string) => out.toLowerCase().includes(value.toLowerCase());
  it("JSON with \\/ escaping (PHP json_encode) is masked", () => {
    const out = screenTokenErrorBody(`{"error":"invalid_grant","refresh_token":"${slashy.replaceAll("/", "\\/")}"}`, [slashy]);
    expect(out).not.toContain(slashy.replaceAll("/", "\\/"));
    expect(out).toContain("invalid_grant");
  });
  it("a secret-named JSON value with \\/ leaves no tail of the secret", () => {
    const secret = "SAPsecret$Zm9v/YmFy+cXV4=";
    const out = screenTokenErrorBody(`{"client_secret":"${secret.replaceAll("/", "\\/")}"}`, [secret]);
    expect(out).not.toContain("YmFy+cXV4=");
  });
  it("Go \\u00XX escapes of a value withhold the body", () => {
    const go = amp.replaceAll("&", "\\u0026").replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
    expect(screenTokenErrorBody(`{"client_secret":"${go}"}`, [amp])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });
  it("a value with every character \\u-escaped withholds the body", () => {
    const all = [...slashy].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    expect(screenTokenErrorBody(`echo ${all}`, [slashy])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });
  it("strict RFC 3986 percent-encoding withholds or masks the value", () => {
    const encoded = "ab%2Bcd%2Fef%20gh%2A%21%28x%29%7E";
    const out = screenTokenErrorBody(`echo ${encoded}`, [strict]);
    expect(out).not.toContain(encoded);
    expect(leaks(out, strict)).toBe(false);
  });
  it("double percent-encoding withholds the body", () => {
    const twice = encodeURIComponent(encodeURIComponent(slashy));
    expect(screenTokenErrorBody(`echo ${twice}`, [slashy])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });
  it("HTML numeric entities withhold the body", () => {
    const html = slashy.replaceAll("/", "&#x2F;");
    expect(screenTokenErrorBody(`<p>${html}</p>`, [slashy])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });
  it("a plain body with escapes but no value passes through unchanged", () => {
    const plain = `{"error":"invalid_grant","error_description":"see https:\\/\\/example.com\\/help \\u0026 retry 100%25"}`;
    expect(screenTokenErrorBody(plain, [slashy])).toBe(plain);
  });
});
