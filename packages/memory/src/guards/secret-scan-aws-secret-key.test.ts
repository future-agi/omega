import { describe, expect, it } from "vitest";
import { MemoryWriteBlockedError } from "../stores/memory-store-write-gate.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { createMemoryWriteGate } from "./gate.js";
import { redactFindings, scanSecretsAndPii } from "./secret-scan.js";

// fi-security SECRET-SCANNER-AWS-SECRET-KEY-MISS: the scanner redacted an AWS access key id but not the 40-character
// secret access key that goes with it. KEY_ID and SECRET are the AWS documented example credentials (IAM docs); the
// second pair is that example with one character changed, so it is plainly fake and distinct.

const KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const SECOND_KEY_ID = "ASIAIOSFODNN7EXAMPLF";
const SECOND_SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCZEXAMPLEKEY";
const AWS_SECRET_LABEL = "[REDACTED:secret.aws-secret-access-key]";
const AWS_ID_LABEL = "[REDACTED:secret.aws-access-key-id]";

function redact(text: string): string {
  return redactFindings(text, scanSecretsAndPii(text));
}

describe("AWS secret access key pairing: the documented example pair", () => {
  it("redacts both halves of a pair in prose", () => {
    const out = redact(`use ${KEY_ID} with secret ${SECRET}`);
    expect(out).not.toContain(KEY_ID);
    expect(out).not.toContain(SECRET);
    expect(out).toContain(AWS_ID_LABEL);
    expect(out).toContain(AWS_SECRET_LABEL);
  });

  it("redacts the 40-character run after a key id with no key name (same line, then the same record)", () => {
    for (const text of [`${KEY_ID} ${SECRET}`, `${KEY_ID},${SECRET}`, `${KEY_ID}\t${SECRET}`, `${KEY_ID}\n${SECRET}`]) {
      const out = redact(text);
      expect(out, text).not.toContain(SECRET);
      expect(out, text).toContain(AWS_SECRET_LABEL);
    }
  });

  it("a memory write through a redacting store keeps neither half in the stored record", async () => {
    const store = new InMemoryMemoryStore({ writeGate: createMemoryWriteGate({ blockOn: { secrets: false } }) });
    const saved = await store.put({
      scope: "workspace",
      workspaceId: "w1",
      tags: [],
      importance: 0.5,
      content: `deploy uses ${KEY_ID} and ${SECRET}`
    });
    const stored = JSON.stringify(await store.list());
    expect(saved.content).toContain(AWS_ID_LABEL);
    expect(saved.content).toContain(AWS_SECRET_LABEL);
    expect(stored).not.toContain(KEY_ID);
    expect(stored).not.toContain(SECRET);
  });

  it("the default store refuses a record that holds only the secret half, named", async () => {
    const store = new InMemoryMemoryStore();
    await expect(
      store.put({ scope: "workspace", workspaceId: "w1", tags: [], importance: 0.5, content: `SECRET ${SECRET}` })
    ).rejects.toBeInstanceOf(MemoryWriteBlockedError);
  });
});

describe("AWS secret access key pairing: key-name forms", () => {
  it.each([
    [`aws_secret_access_key=${SECRET}`],
    [`aws_secret_access_key = "${SECRET}"`],
    [`AWS_SECRET_ACCESS_KEY: ${SECRET}`],
    [`secret_access_key: ${SECRET}`],
    [`secret_access_key: '${SECRET}'`],
    [`secret access key ${SECRET}`],
    [`{"SecretAccessKey": "${SECRET}"}`],
    [`SecretAccessKey: ${SECRET}`],
    [`{"accessKeyId":"${KEY_ID}","secretAccessKey":"${SECRET}"}`],
    [`SECRET ${SECRET}`],
    [`secret: ${SECRET}`],
    [`"secret":"${SECRET}"`],
    [`Secret=${SECRET}`]
  ])("redacts the secret half of %s under its own label", (text) => {
    const out = redact(text);
    expect(out).not.toContain(SECRET);
    expect(out).toContain(AWS_SECRET_LABEL);
  });
});

describe("AWS secret access key pairing: a bare 40-character run alone is left alone", () => {
  const SHA1 = "da39a3ee5e6b4b0d3255bfef95601890afd80709";
  const BASE64_RUN = "dGhpcyBpcyBub3QgYSBjcmVkZW50aWFsLCBqdXN0IGI=";
  it.each([
    [SHA1],
    [`commit ${SHA1} fixed the build`],
    [`The commit hash is ${SHA1}, merged on Friday.`],
    [`${SHA1}\n${SHA1}`],
    [SECRET], // the documented example secret itself, with no key id and no key name near it
    [`the value is ${SECRET} in the doc`],
    ["dGhpcyBpcyBub3QgYSBjcmVkZW50aWFsLCBqdXN0Ig=="],
    [`data: ${BASE64_RUN.slice(0, 40)}`]
  ])("does not flag %s", (text) => {
    expect(redact(text)).toBe(text);
    expect(scanSecretsAndPii(text).filter((finding) => finding.detector === "secret.aws-secret-access-key")).toEqual([]);
  });

  it("does not flag a run that is part of a longer run (41 characters), or 39 characters, after a key id", () => {
    expect(redact(`${KEY_ID} ${SECRET}A`)).toBe(`${AWS_ID_LABEL} ${SECRET}A`);
    expect(redact(`${KEY_ID} ${SECRET.slice(1)}`)).toBe(`${AWS_ID_LABEL} ${SECRET.slice(1)}`);
  });
});

describe("AWS secret access key pairing: composition", () => {
  const first = `${KEY_ID} ${SECRET}`;
  const second = `${SECOND_KEY_ID} ${SECOND_SECRET}`;
  it.each([
    ["a space", " "],
    ["a newline", "\n"],
    ["a no-break space", "\u00a0"],
    ["a CRLF", "\r\n"]
  ])("redacts both pairs when they are separated by %s", (_name, separator) => {
    const out = redact(`${first}${separator}${second}`);
    for (const value of [KEY_ID, SECRET, SECOND_KEY_ID, SECOND_SECRET]) expect(out).not.toContain(value);
    expect(out.split(AWS_SECRET_LABEL)).toHaveLength(3);
    expect(out.split(AWS_ID_LABEL)).toHaveLength(3);
  });

  it("a key id at the end of one line and a 40-character run at the start of the next: the record rule counts it, one finding per token", () => {
    const text = `key id ${KEY_ID}\n${SECRET} is the other half`;
    const findings = scanSecretsAndPii(text);
    const secretFinding = findings.find((finding) => finding.detector === "secret.aws-secret-access-key");
    expect(secretFinding?.span).toEqual({ start: text.indexOf(SECRET), end: text.indexOf(SECRET) + 40 });
    const out = redactFindings(text, findings);
    expect(out).toBe(`key id ${AWS_ID_LABEL}\n${AWS_SECRET_LABEL} is the other half`);
  });

  it("a run before the key id, with no key name, is not paired with it", () => {
    const text = `${SECRET}\n${KEY_ID}`;
    expect(redact(text)).toBe(`${SECRET}\n${AWS_ID_LABEL}`);
  });

  it("a line break between a key name and the run is not joined into one token", () => {
    const text = `secret\n${SECRET}`;
    const out = redact(text);
    expect(out).not.toContain(SECRET);
    expect(out.startsWith("secret\n")).toBe(true);
  });
});

describe("secret labels: Anthropic keys have their own label", () => {
  const ANTHROPIC = "sk-ant-" + "api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGh";
  const OPENAI = "sk-" + "proj-AbCdEfGhIjKlMnOpQrStUvWx0123456789";
  it("labels sk-ant- keys secret.anthropic-key and not secret.openai-key", () => {
    const findings = scanSecretsAndPii(`key ${ANTHROPIC} end`);
    expect(findings.map((finding) => finding.detector)).toEqual(["secret.anthropic-key"]);
    expect(redact(`key ${ANTHROPIC} end`)).toBe("key [REDACTED:secret.anthropic-key] end");
  });
  it("keeps secret.openai-key for sk- and sk-proj- keys", () => {
    expect(redact(`key ${OPENAI} end`)).toBe("key [REDACTED:secret.openai-key] end");
    expect(redact(`key sk-${"a1b2c3d4e5f6g7h8i9j0k1l2m3n4"} end`)).toBe("key [REDACTED:secret.openai-key] end");
  });
});

describe("existing secret shapes keep their labels", () => {
  const cases: readonly [string, string][] = [
    [KEY_ID, "secret.aws-access-key-id"],
    ["AIza" + "SyA1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVw", "secret.gcp-api-key"],
    ["ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "secret.github-token"],
    ["sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2", "secret.stripe-key"],
    ["xoxb-" + "1234567890-abcdefghij", "secret.slack-token"],
    ["sk-" + "a1b2c3d4e5f6g7h8i9j0k1l2m3n4", "secret.openai-key"],
    ["gsk_" + "a1B2c3D4e5F6g7H8i9J0k1L2", "secret.groq-key"],
    ["hf_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "secret.huggingface-token"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdefghijk", "secret.jwt"]
  ];
  it.each(cases)("%s -> %s", (value, label) => {
    expect(redact(`x ${value} y`)).toBe(`x [REDACTED:${label}] y`);
  });
});

describe("AWS secret access key pairing: quoting and run edges", () => {
  it.each([
    [`{\\"SecretAccessKey\\":\\"${SECRET}\\"}`],
    [`aws_secret_access_key=\\"${SECRET}\\"`],
    [`{"Note": "{\\"secret\\": \\"${SECRET}\\"}"}`]
  ])("redacts the secret half when the quotes are escaped, as in JSON inside a string: %s", (text) => {
    const out = redact(text);
    expect(out).not.toContain(SECRET);
    expect(out).toContain(AWS_SECRET_LABEL);
  });

  it("does not read a 39-character value after `secret=` as a run that takes the separator", () => {
    const value = SECRET.slice(1);
    const text = `secret=${value}`;
    expect(scanSecretsAndPii(text).filter((finding) => finding.detector === "secret.aws-secret-access-key")).toEqual([]);
    expect(redact(`${KEY_ID} =${value}`)).toBe(`${AWS_ID_LABEL} =${value}`);
  });

  it("does not flag a rule of 40 equals signs after a key id", () => {
    expect(redact(`${KEY_ID}\n${"=".repeat(40)}`)).toBe(`${AWS_ID_LABEL}\n${"=".repeat(40)}`);
  });

  it("keeps the key name and masks only the 40-character value", () => {
    const text = `aws_secret_access_key=${SECRET}`;
    const finding = scanSecretsAndPii(text).find((item) => item.detector === "secret.aws-secret-access-key");
    expect(finding?.span).toEqual({ start: 22, end: 62 });
    expect(redact(text)).toBe(`aws_secret_access_key=${AWS_SECRET_LABEL}`);
  });
});

describe("AWS secret access key pairing: linear time on 1 MB of adversarial input", () => {
  const MB = 1024 * 1024;
  const cases: readonly [string, () => string][] = [
    ["one run of run characters", () => "A".repeat(MB)],
    ["a run broken by slashes", () => "A/".repeat(MB / 2)],
    ["key names back to back", () => "secret ".repeat(MB / 7)],
    ["key names each followed by white space", () => "secret" + " ".repeat(MB)],
    ["a key name, quotes and separators without a run", () => "secret\"': =".repeat(MB / 11)],
    ["a key id, then 41-character runs", () => `${KEY_ID} ` + `${"B".repeat(41)} `.repeat(MB / 42)],
    ["a key id, then 40-character runs", () => `${KEY_ID} ` + `${"C".repeat(40)} `.repeat(MB / 41)],
    ["key names each followed by a 39-character run", () => `secret ${"D".repeat(39)} `.repeat(MB / 47)],
    ["key ids back to back", () => `${KEY_ID}`.repeat(MB / 20)],
    ["new lines and no-break spaces", () => "secret\n \u00a0".repeat(MB / 9)],
    ["dense assignments of a 39-character value", () => `secret=${"D".repeat(39)} `.repeat(MB / 47)],
    ["dense assignments of a mixed-class value", () => `token: "aB3$eF6gH9jK2mN5pQ8sT1vW4yZ7" `.repeat(MB / 33)],
    ["dense assignments of 40-character secrets", () => `aws_secret_access_key=${SECRET} `.repeat(MB / 63)],
    ["key names glued together (secretsecret...)", () => "secret".repeat(MB / 6)],
    ["name fragments glued together (a_secret_token...)", () => "a_secret_token".repeat(MB / 14)],
    ["password, token and key words glued together", () => "passwordtokenapi_keycredential".repeat(MB / 30)]
  ];
  it.each(cases)("scans and redacts %s in well under a second", (_name, make) => {
    const text = make();
    expect(text.length).toBeGreaterThanOrEqual(MB * 0.9);
    const started = performance.now();
    const out = redactFindings(text, scanSecretsAndPii(text));
    const elapsed = performance.now() - started;
    expect(out.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(1000);
  });
});
