import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { redactSecretsForRendering, redactSecretsInText } from "./secret-redaction.js";

// EE census row EE-OPEN-redaction-regexp-loop::affected-01 (RL 1898, RL 1900, RL 1904). secret-redaction.ts applied
// four patterns with String.prototype.replace: each SECRET_TEXT_REDACTION_RULES pattern in redactSecretsInText (:378),
// each shared token shape in redactSecretValuesInText (:91), the separator strip in normalizeFieldName (:232) and the
// flag-dash strip in commandLineSecretFindings (:422). Each resolves RegExp.prototype[Symbol.replace] when called, so
// code that replaced that method chose the answer and a credential was printed whole. All four now call the replace
// captured when own-fields.ts loaded (regExpReplace), as the passphrase rule already did.
// Nothing here is a real credential: every token is random characters in a known shape.

function hex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

/**
 * An `hf_` token with a 20-character body: SECRET_TEXT_REDACTION_RULES match it (16 or more) and the shared token shapes
 * do not (30 or more), so only the rules loop at :378 masks it.
 */
function ruleShapedSentence(): { readonly text: string; readonly tokens: readonly string[] } {
  const token = `hf_${hex(10)}`;
  return { text: `the worker log printed ${token} while retrying`, tokens: [token] };
}

/** A JWT-shaped and a Slack-shaped token: shapes only the shared token patterns (redactSecretValuesInText) recognise. */
function sharedShapeSentence(): { readonly text: string; readonly tokens: readonly string[] } {
  const jwt = `eyJ${hex(8)}.eyJ${hex(8)}.${hex(12)}`;
  const slack = `xoxb-${hex(12)}`;
  return { text: `the callback echoed ${jwt} and then ${slack} in its error`, tokens: [jwt, slack] };
}

/**
 * A random digit, 17 distinct random letters, then 2 random digits: a value the assigned-value detector reads as
 * generated. The leading digit keeps it clear of every placeholder prefix (`true`, `none`, `null`, `your-` ...).
 */
function generatedValue(): string {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const picked = new Set<string>();
  while (picked.size < 17) picked.add(letters[randomBytes(1)[0]! % letters.length]!);
  const [first, ...rest] = [...randomBytes(3)].map((byte) => String(byte % 10));
  return `${first}${[...picked].join("")}${rest.join("")}`;
}

const originalReplace = RegExp.prototype[Symbol.replace];
afterEach(() => {
  RegExp.prototype[Symbol.replace] = originalReplace;
});

/** Runs `run` with RegExp.prototype[Symbol.replace] replaced by one that changes nothing, and restores it after. */
function withPoisonedReplace<T>(run: () => T): T {
  RegExp.prototype[Symbol.replace] = function replace(this: RegExp, value: string): string {
    return value;
  } as typeof originalReplace;
  try {
    return run();
  } finally {
    RegExp.prototype[Symbol.replace] = originalReplace;
  }
}

describe("redaction with RegExp.prototype[Symbol.replace] replaced", () => {
  it("still masks a token only the redaction rules recognise (:378)", () => {
    const { text, tokens } = ruleShapedSentence();
    const out = withPoisonedReplace(() => redactSecretsInText(text));
    for (const token of tokens) expect(out.includes(token)).toBe(false);
    expect(out).toContain("[redacted]");
  });

  it("still masks tokens only the shared token shapes recognise (:91)", () => {
    const { text, tokens } = sharedShapeSentence();
    const out = withPoisonedReplace(() => redactSecretsInText(text));
    for (const token of tokens) expect(out.includes(token)).toBe(false);
  });

  it("still masks a field only its normalised name marks as secret, api_key (:232)", () => {
    const value = hex(12);
    const out = withPoisonedReplace(() => redactSecretsForRendering({ api_key: value, region: "us-east-1" }));
    expect(out.api_key).not.toBe(value);
    expect(out.region).toBe("us-east-1");
  });

  // Also passes before the fix: the assigned-value detector accepts the leading dashes the strip removes, so this
  // case pins the result of the captured strip rather than reproducing a leak.
  it("still masks a --api-key value given after a space (:422)", () => {
    const value = generatedValue();
    const out = withPoisonedReplace(() => redactSecretsInText(`run --api-key ${value} now`));
    expect(out.includes(value)).toBe(false);
    expect(out).toContain("run --api-key ");
  });

  it("control: masks the same inputs with the built-in replace in place", () => {
    for (const { text, tokens } of [ruleShapedSentence(), sharedShapeSentence()]) {
      const out = redactSecretsInText(text);
      for (const token of tokens) expect(out.includes(token)).toBe(false);
    }
    const value = hex(12);
    expect(redactSecretsForRendering({ api_key: value }).api_key).not.toBe(value);
    const flagValue = generatedValue();
    expect(redactSecretsInText(`run --api-key ${flagValue} now`).includes(flagValue)).toBe(false);
  });
});
