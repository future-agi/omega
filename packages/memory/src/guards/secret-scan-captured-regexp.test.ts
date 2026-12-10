import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { scanSecretsAndPii } from "./secret-scan.js";

// RL 1904(2)/1906, EE census row EE-OPEN-redaction-regexp-loop. The memory write-path detectors resolved a
// RegExp.prototype method when they ran: every detector iterated text.matchAll (:65, :91, :121, :187), the card check
// stripped separators with raw.replace (:96) and checked digits with .test (:38), and the assigned-value judge split the
// value with .split(/[-_.]/) (:159) and decided with .test (:160, :163, :166, :192, :198). Code that replaced one of those
// methods decided whether a credential or card number was found (and @omega/core's command-line redaction judges each
// candidate with this scan). They now call regExpMatchAll, regExpReplace and regExpTest from internal/own-fields.ts, and
// the split is done without a RegExp. Nothing here is a real credential or card: every value is random.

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

/** A random 16-digit number that passes Luhn, written in groups of four. */
function luhnCardNumber(): string {
  const digits = [...randomBytes(15)].map((byte) => byte % 10);
  digits[0] = 4;
  let sum = 0;
  for (let index = 0; index < 15; index += 1) {
    let digit = digits[14 - index]!;
    if (index % 2 === 0) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  const all = [...digits, (10 - (sum % 10)) % 10].join("");
  return all.match(/\d{4}/g)!.join(" ");
}

/** One input per detector family the scan reaches through a RegExp method, and the detector that must report it. */
function inputs(): ReadonlyArray<{ readonly text: string; readonly secret: string; readonly detector: string }> {
  const key = `sk-${randomBytes(16).toString("hex")}`;
  const card = luhnCardNumber();
  const password = generatedValue();
  return [
    { text: `the worker log printed ${key} while retrying`, secret: key, detector: "secret.openai-key" },
    { text: `charge card ${card} for the renewal`, secret: card, detector: "pii.credit-card" },
    { text: `db_password = ${password}`, secret: password, detector: "secret.assigned-value" }
  ];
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
afterEach(() => restore());

/** The detectors that reported each input, collected while RegExp.prototype is replaced and restored before any assert. */
function detectorsFound(replace: () => void): string[][] {
  const cases = inputs();
  try {
    replace();
    return cases.map(({ text, secret }) => scanSecretsAndPii(text)
      .filter((finding) => finding.span !== undefined && text.slice(finding.span.start, finding.span.end).includes(secret.slice(0, 8)))
      .map((finding) => finding.detector));
  } finally {
    restore();
  }
}
const expected = () => inputs().map(({ detector }) => detector);

describe("memory secret scan with a RegExp.prototype method replaced", () => {
  const poisons: ReadonlyArray<readonly [string, () => void]> = [
    ["Symbol.matchAll (finds nothing)", () => replaceOnRegExpPrototype(Symbol.matchAll, function* forged() {})],
    ["exec (matches nothing)", () => replaceOnRegExpPrototype("exec", () => null)],
    ["test (always false)", () => replaceOnRegExpPrototype("test", () => false)],
    ["Symbol.replace (changes nothing)", () => replaceOnRegExpPrototype(Symbol.replace, function replace(value: string) { return value; })],
    ["Symbol.split (three plain words)", () => replaceOnRegExpPrototype(Symbol.split, () => ["one", "two", "three"])]
  ];
  for (const [name, poison] of poisons) {
    it(`still reports every input with ${name}`, () => {
      const found = detectorsFound(poison);
      expected().forEach((detector, index) => expect(found[index]).toContain(detector));
    });
  }

  it("control: reports every input with the built-in methods in place", () => {
    const found = detectorsFound(() => undefined);
    expected().forEach((detector, index) => expect(found[index]).toContain(detector));
  });
});
