import { describe, expect, it } from "vitest";
import { redactSecretsInJsonValue, redactSecretsInText, redactSecretValuesInText, REDACTED_PLACEHOLDER } from "./secret-redaction.js";
import type { JsonValue } from "./types.js";

const SAMPLES: Record<string, string> = {
  githubPat: "github_pat_" + "C".repeat(45),
  awsSession: "ASIA" + "ABCDEFGHIJKLMNOP",
  openai: "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0k1L2",
  anthropic: "sk-ant-api03-" + "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2",
  github: "ghp_" + "A".repeat(36),
  aws: "AKIA" + "ABCDEFGHIJKLMNOP",
  hf: "hf_" + "b".repeat(34),
  google: "AIza" + "x".repeat(35),
  slack: "xoxb-" + "1234567890-abcdef",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk"
};

describe("secret redaction: invariants", () => {
  it("masks every known token shape wherever it sits in prose, and leaves no trace of it", () => {
    for (const [name, secret] of Object.entries(SAMPLES)) {
      for (const wrap of [(s: string) => s, (s: string) => `key is ${s}, thanks`, (s: string) => `{"v":"${s}"}`, (s: string) => `a\n${s}\nb`, (s: string) => `${s} ${s}`]) {
        const out = redactSecretValuesInText(wrap(secret));
        expect(out, name).not.toContain(secret);
        expect(out, name).toContain(REDACTED_PLACEHOLDER);
      }
    }
  });

  it("the free-text redactor (trace content sent to Future AGI) masks every known token shape too", () => {
    for (const [name, secret] of Object.entries(SAMPLES)) {
      const out = redactSecretsInText(`tool said: ${secret} and then ${secret}`);
      expect(out, name).not.toContain(secret);
      expect(out, name).toContain(REDACTED_PLACEHOLDER);
      expect(redactSecretsInText("plain prose with token: string and key=value survives")).toBe("plain prose with token: string and key=value survives");
    }
  });

  it("is idempotent and never grows secrets: redact(redact(x)) === redact(x)", () => {
    for (const secret of Object.values(SAMPLES)) {
      const once = redactSecretValuesInText(`before ${secret} after`);
      expect(redactSecretValuesInText(once)).toBe(once);
      const t = redactSecretsInText(`curl -H 'Authorization: Bearer ${secret}' https://u:p4ssw0rd@h/x?token=${secret}`);
      expect(redactSecretsInText(t)).toBe(t);
      expect(t).not.toContain(secret);
      expect(t).not.toContain("p4ssw0rd");
    }
  });

  it("leaves ordinary prose and code untouched", () => {
    for (const text of ["", "hello world", "token: string", "const key = 'a'", "sk-short", "AKIA is a prefix", "see https://example.com/a?b=c", "the ghp_ prefix"]) {
      expect(redactSecretsInText(text)).toBe(text);
      expect(redactSecretValuesInText(text)).toBe(text);
    }
  });

  it("walks nested JSON: sensitive scalar fields are masked at any depth, containers keep their structure, input is not mutated", () => {
    const input = {
      name: "agent",
      apiKey: "plain-value-123",
      nested: { list: [{ password: "hunter22" }, { note: `use ${SAMPLES.github}` }], securitySchemes: { apiKey: { type: "apiKey", name: "X-Key", in: "header" } } },
      count: 3,
      flag: true,
      nothing: null
    };
    const snapshot = JSON.stringify(input);
    const out = redactSecretsInJsonValue(input as unknown as JsonValue) as Record<string, any>;
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(out.apiKey).not.toContain("plain-value-123");
    expect(out.nested.list[0].password).not.toContain("hunter22");
    expect(out.nested.list[1].note).not.toContain(SAMPLES.github);
    expect(out.nested.securitySchemes.apiKey).toEqual({ type: "apiKey", name: "X-Key", in: "header" });
    expect([out.name, out.count, out.flag, out.nothing]).toEqual(["agent", 3, true, null]);
  });

  it("property: random JSON keeps its shape (same keys, same array lengths) after redaction", () => {
    let seed = 11;
    const rnd = (): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const names = ["a", "token", "password", "list", "x", "api_key"];
    const gen = (depth: number): JsonValue => {
      const r = rnd();
      if (depth > 3 || r < 0.3) return rnd() < 0.5 ? `v${Math.floor(rnd() * 99)}` : Math.floor(rnd() * 9);
      if (r < 0.55) return Array.from({ length: Math.floor(rnd() * 4) }, () => gen(depth + 1));
      return Object.fromEntries(Array.from({ length: Math.floor(rnd() * 4) }, () => [names[Math.floor(rnd() * names.length)]!, gen(depth + 1)]));
    };
    const shape = (v: JsonValue): unknown => Array.isArray(v) ? v.map(shape) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)])) : "leaf";
    for (let i = 0; i < 300; i++) {
      const v = gen(0);
      expect(shape(redactSecretsInJsonValue(v))).toEqual(shape(v));
    }
  });

  it("exact values shorter than 8 characters are never used as a mask, so common words survive; longer ones are masked everywhere", () => {
    expect(redactSecretsInText("pass pass pass", { values: ["pass"] })).toBe("pass pass pass");
    expect(redactSecretsInText("x supersecretvalue y supersecretvalue", { values: ["supersecretvalue"] })).toBe(`x ${REDACTED_PLACEHOLDER} y ${REDACTED_PLACEHOLDER}`);
    // a longer secret that contains a shorter one is masked whole, not left half-visible
    expect(redactSecretsInText("abcdefghij-KLMNOPQRS", { values: ["abcdefghij", "abcdefghij-KLMNOPQRS"] })).toBe(REDACTED_PLACEHOLDER);
  });
});

// Keys of the vendors Omega routes or integrates natively, by their documented prefixes. Synthetic bodies from a
// seeded generator, with each vendor's length and alphabet (checked against real keys' shapes, never their values).
describe("secret redaction: routed and integrated vendors' key shapes", () => {
  let seed = 0x5eed;
  const random = (): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const draw = (alphabet: string, length: number): string => Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
  const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const HEX = "0123456789abcdef";
  const SHAPES: Record<string, () => string> = {
    groq: () => `gsk_${draw(ALNUM, 52)}`,
    xai: () => `xai-${draw(ALNUM, 80)}`,
    fireworks: () => `fw_${draw(ALNUM, 21)}`,
    together: () => `tgp_v1_${draw(`${ALNUM}_-`, 43)}`,
    bedrockBearer: () => `ABSK${draw(`${ALNUM}+/`, 124)}==`,
    tavily: () => `tvly-dev-${draw(ALNUM, 32)}`,
    pinecone: () => `pcsk_${draw(`${ALNUM}_`, 70)}`,
    e2b: () => `e2b_${draw(HEX, 40)}`,
    daytona: () => `dtn_${draw(HEX, 64)}`
  };
  const WRAPS = [(s: string) => s, (s: string) => `my key is ${s} and more`, (s: string) => `{"v":"${s}"}`, (s: string) => `a\n${s}\nb`, (s: string) => `"${s}",`];

  it("masks every shape in prose and JSON text, through both redactors, for 50 drawn keys each", () => {
    for (const [name, make] of Object.entries(SHAPES)) {
      for (let i = 0; i < 50; i += 1) {
        const key = make();
        for (const wrap of WRAPS) {
          expect(redactSecretValuesInText(wrap(key)), name).not.toContain(key);
          expect(redactSecretsInText(wrap(key)), name).not.toContain(key);
        }
        expect(JSON.stringify(redactSecretsInJsonValue({ note: `use ${key}` })), name).not.toContain(key);
      }
    }
  });

  it("leaves identifiers that only share a prefix alone", () => {
    for (const text of ["the gsk_ prefix", "xai-grok-4", "fw_firewallrulesconfiguration", "tgp_v1_ is Together's prefix", "ABSK", "tvly-dev", "pcsk_ keys", "e2b_sandbox_template", "dtn_runner"]) {
      expect(redactSecretsInText(text)).toBe(text);
      expect(redactSecretValuesInText(text)).toBe(text);
    }
  });
});
