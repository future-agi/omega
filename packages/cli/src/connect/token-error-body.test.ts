import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  TOKEN_ERROR_BODY_READ_LIMIT,
  TOKEN_ERROR_BODY_UNREADABLE,
  TOKEN_ERROR_BODY_WITHHELD,
  readTokenErrorBody,
  screenTokenErrorBody,
  screenedTokenErrorText
} from "./token-error-body.js";

/** A response whose body stream errors on the first read. */
function erroringResponse(): Response {
  return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("connection reset")); } }), { status: 400 });
}

describe("token-error-body", () => {
  it("has the documented constants", () => {
    expect(TOKEN_ERROR_BODY_READ_LIMIT).toBe(64 * 1024);
    expect(TOKEN_ERROR_BODY_UNREADABLE).toBe("[body unreadable]");
    expect(TOKEN_ERROR_BODY_WITHHELD).toBe("[body withheld]");
  });

  describe("unreadable body", () => {
    it("a body stream that errors gives the constant text", async () => {
      expect(await readTokenErrorBody(erroringResponse())).toBeUndefined();
      expect(await screenedTokenErrorText(erroringResponse(), ["a-long-secret-value-1234"], 300)).toBe(TOKEN_ERROR_BODY_UNREADABLE);
    });

    it("a response whose text() rejects (no stream) gives the constant text", async () => {
      const response = { body: null, text: async () => { throw new Error("aborted"); } } as unknown as Response;
      expect(await screenedTokenErrorText(response, [], 500)).toBe(TOKEN_ERROR_BODY_UNREADABLE);
    });

    it("an already consumed body gives the constant text", async () => {
      const response = new Response("used", { status: 400 });
      await response.text();
      expect(await screenedTokenErrorText(response, [], 500)).toBe(TOKEN_ERROR_BODY_UNREADABLE);
    });
  });

  describe("screening cap", () => {
    it("a single chunk larger than the cap is cut at the cap", async () => {
      const text = await readTokenErrorBody(new Response("c".repeat(TOKEN_ERROR_BODY_READ_LIMIT + 4096), { status: 400 }));
      expect(text).toHaveLength(TOKEN_ERROR_BODY_READ_LIMIT);
    });

    it("a secret placed after 64 KiB is not read, so it is not echoed", async () => {
      // Built at run time, so no secret-shaped literal is committed: a fixed "-_aZ" fragment and 29 random bytes.
      const secret = `-_aZ${randomBytes(29).toString("base64url")}`;
      const body = `${"x".repeat(TOKEN_ERROR_BODY_READ_LIMIT)}${secret}`;
      // No secret value passed: only the cap keeps it out.
      const text = await screenedTokenErrorText(new Response(body, { status: 400 }), [], 10 * TOKEN_ERROR_BODY_READ_LIMIT);
      expect(text).not.toContain(secret);
      expect(text).not.toContain("after-cap");
      expect(text).toBe(""); // the read stops at the cap inside one token run, which is dropped whole
    });
  });

  describe("screenTokenErrorBody", () => {
    it("a body without secrets is unchanged", () => {
      const body = '{"error":"invalid_grant","error_description":"The provided authorization grant is invalid or expired."}';
      expect(screenTokenErrorBody(body, ["4/0AeaYSHB+xQz=kP9vR2mT7wLs"])).toBe(body);
      expect(screenTokenErrorBody(body, [])).toBe(body);
    });

    it("a short (<8 char) secret value present in the body withholds the whole body", () => {
      expect(screenTokenErrorBody('{"error":"invalid_grant","code":"ab12XY"}', ["ab12XY"])).toBe(TOKEN_ERROR_BODY_WITHHELD);
      // In another letter case too.
      expect(screenTokenErrorBody('{"error":"invalid_grant","code":"AB12xy"}', ["ab12XY"])).toBe(TOKEN_ERROR_BODY_WITHHELD);
      // Percent spelling of a short value.
      expect(screenTokenErrorBody("bad code a%2Fb%2Bc", ["a/b+c"])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    });

    it("a short secret value absent from the body leaves it unchanged", () => {
      expect(screenTokenErrorBody("invalid_grant", ["zq9Kw"])).toBe("invalid_grant");
    });

    it("a long secret value is masked in its raw, JSON-escaped, percent and form spellings", () => {
      const secret = '4/0AeaYSHB+xQz=kP9"vR2mT7\\wLs cAbD8nFq';
      const json = JSON.stringify(secret).slice(1, -1);
      const percent = encodeURIComponent(secret);
      const form = new URLSearchParams({ v: secret }).toString().slice(2);
      const out = screenTokenErrorBody(`raw ${secret} | json ${json} | pct ${percent} | form ${form}`, [secret]);
      for (const spelling of [secret, json, percent, form]) expect(out.toLowerCase()).not.toContain(spelling.toLowerCase());
      expect(out).toContain("raw ");
      expect(out).toContain("| form ");
    });

    it("a long secret value in another letter case withholds the body", () => {
      // Built at run time, so no secret-shaped literal is committed: a fixed "-_aZ" fragment and 29 random
      // bytes, 43 base64url characters as before, with both letter cases so the upper-case echo differs.
      const secret = `-_aZ${randomBytes(29).toString("base64url")}`;
      expect(screenTokenErrorBody(`bad verifier ${secret.toUpperCase()}`, [secret])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    });

    it("masks an Anthropic API key shape not among the request's values", () => {
      const key = `sk-ant-api03-${"Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7".repeat(3)}-AA`;
      const out = screenTokenErrorBody(`{"error":"invalid_client","detail":"key ${key} rejected"}`, []);
      expect(out).not.toContain(key);
      expect(out).not.toContain("Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7");
      expect(out).toContain("invalid_client");
    });

    it("masks a PEM private key block", () => {
      const pem = [
        "-----BEGIN PRIVATE KEY-----",
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
        "MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu",
        "-----END PRIVATE KEY-----"
      ].join("\n");
      const out = screenTokenErrorBody(`error: invalid_client\n${pem}\n`, []);
      expect(out).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj");
      expect(out).not.toContain("MzEfYyjiWA4R4");
      expect(out).toContain("invalid_client");
    });
  });

  describe("screenedTokenErrorText", () => {
    it("a body without secrets is unchanged when short and cut to max when long", async () => {
      const body = '{"error":"invalid_grant"}';
      expect(await screenedTokenErrorText(new Response(body, { status: 400 }), ["4/0AeaYSHB+xQz=kP9vR2mT7wLs"], 300)).toBe(body);
      const long = "invalid_grant: the grant is expired. ".repeat(30);
      expect(await screenedTokenErrorText(new Response(long, { status: 400 }), [], 300)).toBe(long.slice(0, 296)); // "inva" at the cut is dropped
    });

    it("screens the request's values before the cut", async () => {
      const refresh = "1//0gRt+Kp9xQz=Lm/Wv8sNd4Yh2BqJcE7uT";
      const text = await screenedTokenErrorText(
        new Response(`{"error":"invalid_grant","refresh_token":"${refresh}"}`, { status: 400 }), [refresh], 500);
      expect(text).not.toContain(refresh);
      expect(text).toContain("invalid_grant");
    });

    it("ignores undefined and empty secret values", async () => {
      expect(await screenedTokenErrorText(new Response("invalid_request", { status: 400 }), [undefined, ""], 300)).toBe("invalid_request");
    });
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
