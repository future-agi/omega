import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { redactSecretsInText } from "./secret-redaction.js";

// RL 1904/1906, EE census row EE-OPEN-redaction-regexp-loop. Two scans in redactSecretsInText resolved a
// RegExp.prototype method when they ran: redactUrlUserinfo read each character with URL_SCHEME_CHAR.test,
// URL_SCHEME_START.test and WHITESPACE.test (secret-redaction.ts:254, :255, :258; the built-in `test` also reads
// `exec`), and commandLineSecretFindings iterated text.matchAll(COMMAND_LINE_SECRET) (:419). Code that replaced one of
// those methods decided whether a URL password or a `--password <value>` argument was printed. They now call
// regExpTester (one copy per pattern, made at load) and regExpMatchAll (own-fields.ts), which use the methods captured
// at load.
// Nothing here is a real credential: every value is random characters.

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

const saved = new Map<PropertyKey, PropertyDescriptor | undefined>();
function replaceOnRegExpPrototype(key: PropertyKey, value: unknown): void {
  if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(RegExp.prototype, key));
  Object.defineProperty(RegExp.prototype, key, { configurable: true, writable: true, value });
}
function restore(): void {
  for (const [key, descriptor] of saved) {
    if (descriptor === undefined) Reflect.deleteProperty(RegExp.prototype, key);
    else Object.defineProperty(RegExp.prototype, key, descriptor);
  }
  saved.clear();
}
/** Runs `run` with RegExp.prototype changed by `replace`, and restores it before anything asserts. */
function whileReplaced(replace: () => void, run: () => string): string {
  try {
    replace();
    return run();
  } finally {
    restore();
  }
}
afterEach(() => restore());

const originalMatchAll = RegExp.prototype[Symbol.matchAll];
/**
 * A Symbol.matchAll that finds nothing for the command-line pattern (a secret-like name or flag, then spaces or tabs)
 * and keeps the built-in for every other pattern. The assigned-value scan in @omega/memory, which judges each
 * command-line candidate, iterates with matchAll too and is captured in its own pick; leaving it the built-in keeps this
 * case about :419.
 */
function hideCommandLineMatches(): void {
  replaceOnRegExpPrototype(Symbol.matchAll, function matchAll(this: RegExp, value: string) {
    return this.source.includes(String.raw`([ \t]+)`) ? [][Symbol.iterator]() : Reflect.apply(originalMatchAll, this, [value]);
  });
}

describe("free-text redaction with a RegExp.prototype scan method replaced", () => {
  for (const [method, answer] of [["test", false], ["exec", null]] as const) {
    it(`still masks a URL password with RegExp.prototype.${method} replaced (:254, :255, :258)`, () => {
      const password = generatedValue();
      const out = whileReplaced(() => replaceOnRegExpPrototype(method, () => answer),
        () => redactSecretsInText(`connecting to postgres://deploy:${password}@db.internal.example:5432/app`));
      expect(out.includes(password)).toBe(false);
      expect(out).toContain("postgres://[redacted]@db.internal.example");
    });
  }

  it("still masks a --password argument with Symbol.matchAll hiding command-line matches (:419)", () => {
    const value = generatedValue();
    const out = whileReplaced(hideCommandLineMatches, () => redactSecretsInText(`deploy --password ${value} now`));
    expect(out.includes(value)).toBe(false);
    expect(out).toContain("deploy --password ");
  });

  // With @omega/memory's assigned-value scan captured too (secret-scan.ts:187), a Symbol.matchAll replaced for every
  // pattern no longer hides a command-line secret: both the candidate scan (:419) and its judge run on captured exec.
  it("still masks a --password argument with Symbol.matchAll replaced for every pattern (:419 + @omega/memory)", () => {
    const value = generatedValue();
    const out = whileReplaced(() => replaceOnRegExpPrototype(Symbol.matchAll, function* forged() {}),
      () => redactSecretsInText(`deploy --password ${value} now`));
    expect(out.includes(value)).toBe(false);
  });

  it("control: masks the same texts with the built-in methods in place", () => {
    const password = generatedValue();
    const value = generatedValue();
    const out = redactSecretsInText(`postgres://deploy:${password}@db.internal.example:5432/app deploy --password ${value} now`);
    expect(out.includes(password)).toBe(false);
    expect(out.includes(value)).toBe(false);
  });
});
