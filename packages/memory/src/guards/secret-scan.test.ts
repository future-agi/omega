import { describe, expect, it } from "vitest";
import { redactFindings, scanSecretsAndPii } from "./secret-scan.js";

describe("secret scan: Stripe keys (red-team F3)", () => {
  it.each(["sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2", "rk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2", "whsec_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3"])(
    "flags and redacts %s",
    (secret) => {
      const text = `stripe=${secret} ok`;
      const findings = scanSecretsAndPii(text);
      expect(findings.some((finding) => finding.detector === "secret.stripe-key")).toBe(true);
      expect(redactFindings(text, findings)).not.toContain(secret);
    }
  );
});

describe("secret scan: unprefixed secrets next to secret-like names", () => {
  const awsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYZQ4RTVBEXAMPLEKEY";
  const cases: readonly [string, string, string][] = [
    ["ini", `aws_secret_access_key = ${awsSecret}`, awsSecret],
    ["env", `export AWS_SECRET_ACCESS_KEY=${awsSecret}`, awsSecret],
    ["json", `{"aws_secret_access_key": "${awsSecret}"}`, awsSecret],
    ["yaml", `client_secret: 'Zq4RtVb0xk29Ls8mPq7Wn3Yd5Hf1Jc6A'`, "Zq4RtVb0xk29Ls8mPq7Wn3Yd5Hf1Jc6A"],
    ["token", `GITLAB_TOKEN=9f86d081884c7d659a2feaa0c55ad015`, "9f86d081884c7d659a2feaa0c55ad015"],
    ["password", `password=Tr0ub4dor&3xQ`, "Tr0ub4dor&3xQ"],
    ["api_key", `api_key: kQ8zT2vLm9XcW4nB7pRs`, "kQ8zT2vLm9XcW4nB7pRs"]
  ];
  it.each(cases)("redacts the value in %s form but keeps the name", (_label, text, secret) => {
    const redacted = redactFindings(text, scanSecretsAndPii(text));
    expect(redacted).not.toContain(secret);
    expect(redacted).toMatch(/secret|token|password|api_key/i);
  });
  it.each([
    "password: string",
    "api_key: your-api-key-here",
    "token = process.env.TOKEN",
    "Set the SECRET_KEY environment variable to a long random value.",
    "password=<your password>",
    "api_key: ${OPENAI_API_KEY}",
    "max_tokens: 4096",
    "token_budget=1000000000000000",
    "secret: changeme",
    "The access token expires after one hour, so refresh it.",
    'const token = getToken("session-refresh-handler")'
  ])("leaves ordinary text alone: %s", (text) => {
    expect(scanSecretsAndPii(text)).toEqual([]);
  });
});

describe("secret scan: named-value false-positive guards", () => {
  it.each([
    "S3_ACCESS_KEY_ID: STAND_IN_S3.accessKeyId",
    "tokens: gen_ai.usage.input_tokens=50",
    "OPENSEARCH_PASSWORD='Choose-a-str0ng-password'"
  ])("leaves code references and phrases alone: %s", (text) => {
    expect(scanSecretsAndPii(text)).toEqual([]);
  });
});

describe("secret scan: assigned values (camelCase names and identifiers)", () => {
  const V = "a1B2c3D4e5F6g7H8i9J0kLmN";
  it.each([`{"accessToken": "${V}"}`, `refreshToken: ${V}`, `authToken=${V}`, `clientSecret=${V}`])("masks %s", (text) => {
    const out = redactFindings(text, scanSecretsAndPii(text));
    expect(out).not.toContain(V);
  });
  it.each([
    `"secretName": "billing-db-credentials-v2"`,
    `secretName: my-db-credentials-v2`,
    `credential_path=/etc/gcp/sa-key-2024.json`,
    `api_key_id: key_2024_prod_v3`,
    `secret: base64FromString(credential2024)`
  ])("leaves the identifier %s", (text) => {
    expect(redactFindings(text, scanSecretsAndPii(text))).toBe(text);
  });
});
