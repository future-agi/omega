import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ContentEncoder } from "./futureagi-content.js";
import { toOpenTelemetryGenAISpans, traceEvent } from "./index.js";
import { redactSecretsInText } from "./secret-redaction.js";

// A private key the redaction steps leave visible is masked by its body.
// In the earlier code, a name rule (`password=`, `token=`, `api_key=`) takes the key's BEGIN line as its value,
// a known value can overlap that line, and a key with no END line is not recognised in a short value, so the key
// body was exported. The fix keeps every earlier step as it was and adds one last step that masks any 8-character
// run of a key body (found in the input) still present in the result, so it never masks less than before.

const body = rsaKeyBodyLines(2); // two body lines of an RSA key generated at load: no key bytes are committed
const complete = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
const unterminated = `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}`;

/** No 8-character run of any body line is left. */
function expectNoKeyBody(out: string, keyBody: string, label: string): void {
  for (const line of keyBody.split("\n")) {
    for (let at = 0; at + 8 <= line.length; at += 4) expect(out, `${label}: ${line.slice(at, at + 8)}`).not.toContain(line.slice(at, at + 8));
  }
}

function otelStatus(error: string): string {
  const events = [traceEvent("trace_pk", "run_pk", "run.started", { agentId: "a" }), traceEvent("trace_pk", "run_pk", "run.failed", { error })];
  return String(toOpenTelemetryGenAISpans(events).find((span) => span.name === "invoke_agent a")?.status?.message ?? "");
}

describe("a private key the redaction steps leave visible is masked by its body", () => {
  it("a complete key after password=, token= or api_key=, in text, trace content and the OTel status", () => {
    for (const text of [`ssh-add: password=${complete} tail`, `token=${complete}`, `load failed: api_key=${complete}`]) {
      expectNoKeyBody(redactSecretsInText(text), body, `text ${text.slice(0, 14)}`);
      expectNoKeyBody(new ContentEncoder({}).text(text), body, `encoder ${text.slice(0, 14)}`);
      expectNoKeyBody(String(new ContentEncoder({}).io("output", text, "text")["output.value"]), body, `io ${text.slice(0, 14)}`);
      expectNoKeyBody(otelStatus(text), body, `otel ${text.slice(0, 14)}`);
    }
    expect(redactSecretsInText(`ssh-add: password=${complete} tail`)).toContain(" tail");
  });

  it("a short key with no END line, under any name", () => {
    for (const text of [`note=${unterminated}`, unterminated, `password=${unterminated}`]) {
      expectNoKeyBody(redactSecretsInText(text), body, `text ${text.slice(0, 8)}`);
      expectNoKeyBody(new ContentEncoder({}).text(text), body, `encoder ${text.slice(0, 8)}`);
      expectNoKeyBody(new ContentEncoder({}).json({ note: text }), body, `json ${text.slice(0, 8)}`);
    }
  });

  it("a known secret value that overlaps the BEGIN line", () => {
    expectNoKeyBody(redactSecretsInText(complete, { values: ["-----BEGIN"] }), body, "text");
    expectNoKeyBody(new ContentEncoder({ secretValues: ["-----BEGIN"] }).text(complete), body, "encoder");
    expectNoKeyBody(new ContentEncoder({ secretValues: ["-----BEGIN"] }).text(unterminated), body, "encoder unterminated");
  });

  it("two keys where a name rule takes the first END line and a known value the second BEGIN line", () => {
    const one = ed25519Pkcs8Base64(); // a complete PKCS#8 key, generated at run time
    const two = ed25519Pkcs8Base64();
    const text = `-----BEGIN PRIVATE KEY-----\n${one}\npassword=-----END PRIVATE KEY-----\nsecond=-----BEGIN PRIVATE KEY-----\n${two}\n-----END PRIVATE KEY-----\n`;
    for (const out of [redactSecretsInText(text, { values: ["second=-----BEGIN"] }), new ContentEncoder({ secretValues: ["second=-----BEGIN"] }).text(text)]) {
      expectNoKeyBody(out, one, "first key");
      expectNoKeyBody(out, two, "second key");
    }
  });

  it("known values that chain across a key's END line and a following name", () => {
    const text = "-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END PRIVATE KEY-----password=password=Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4 tail";
    const out = redactSecretsInText(text, { values: ["PRIVATE KEY-----password=", "password=password="] });
    expect(out).not.toContain("MIIEowIBAAKCAQEA");
    expect(out).not.toContain("Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4");
  });

  it("a stray BEGIN line far before a key does not hide that key's body", () => {
    const keyBody = Array.from({ length: 25 }, (_, line) => "MIIEow" + String(line).padStart(2, "0") + "AAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun").join("\n");
    const text = `password=-----BEGIN PRIVATE KEY----- expected\n${"lorem ipsum dolor sit amet ".repeat(608)}\npassword=-----BEGIN RSA PRIVATE KEY-----\n${keyBody}\n-----END RSA PRIVATE KEY-----`;
    expectNoKeyBody(redactSecretsInText(text), keyBody, "text");
    expectNoKeyBody(otelStatus(text), keyBody, "otel");
    expectNoKeyBody(redactSecretsInText(`-----BEGIN PRIVATE KEY-----\n${"x".repeat(20_000)}\n-----BEGIN RSA PRIVATE KEY-----\n${keyBody}`, { values: ["-----BEGIN RSA"] }), keyBody, "no END anywhere");
  });

  it("leaves text without a private key as it was", () => {
    expect(redactSecretsInText("password=hunter22 next")).toBe("password=[redacted] next");
    const certificate = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\n-----END CERTIFICATE-----";
    expect(redactSecretsInText(certificate)).toBe(certificate);
    expect(redactSecretsInText("the file starts with BEGIN PRIVATE KEY")).toBe("the file starts with BEGIN PRIVATE KEY");
  });

  it("stays linear: self-overlapping values next to a key, several 4096-bit key bodies, and a large text with no key", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END PRIVATE KEY-----";
    const bigBody = (seed: number): string =>
      Array.from({ length: 50 }, (_, line) => Array.from({ length: 64 }, (_, at) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(seed * 131 + line * 67 + at * 29) % 64]).join("")).join("\n");
    const keys = Array.from({ length: 6 }, (_, seed) => `password=-----BEGIN PRIVATE KEY-----\n${bigBody(seed + 1)}\n-----END PRIVATE KEY----- note`).join("\n");
    const cases: Array<readonly [string, readonly string[]]> = [
      [pem + "a".repeat(256_000), ["-----aaaaaaa", "aaaaaaaa"]],
      [pem + "-".repeat(256_000), ["--------"]],
      [keys, []],
      ["-----BEGIN PRIVATE KEY-----\n".repeat(5_000), []],
      ["lorem ipsum dolor sit amet ".repeat(40_000), []]
    ];
    for (const [text, values] of cases) {
      const started = performance.now();
      const out = redactSecretsInText(text, { values });
      expect(performance.now() - started, `${String(text.length)} chars`).toBeLessThan(1_000);
      expect(out).not.toContain("MIIEowIBAAKCAQEA");
    }
    expectNoKeyBody(redactSecretsInText(keys), bigBody(3), "4096-bit body");
  });
});

/** The first `count` base64 body lines of a freshly generated RSA private key (PKCS#1 PEM), joined by newlines. */
function rsaKeyBodyLines(count: number): string {
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  return pem.split("\n").filter((line) => line !== "" && !line.startsWith("-----")).slice(0, count).join("\n");
}

/** A freshly generated Ed25519 private key as base64 PKCS#8 DER: 48 bytes, 64 characters, like the literals it replaces. */
function ed25519Pkcs8Base64(): string {
  return generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
}
