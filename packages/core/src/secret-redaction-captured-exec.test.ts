import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { redactSecretsInText } from "./secret-redaction.js";

// privateKeyBodyWindows found the BEGIN and END lines of
// a private key with PRIVATE_KEY_BEGIN.exec / PRIVATE_KEY_END.exec, resolved on RegExp.prototype when called. Code
// that replaced RegExp.prototype.exec chose the answer: no BEGIN line found, no key-body windows, and a fragment of
// the key body echoed elsewhere in the text was printed whole. The loops now call the exec captured when
// own-fields.ts loaded (regExpExec), as the :297 passphrase rule calls the captured replace.

/** A PEM-shaped block of random base64 (not a key; nothing here is a real credential), and a fragment of its body. */
function keyShapedText(): { readonly text: string; readonly bodyLines: readonly string[]; readonly fragment: string } {
  const body = randomBytes(96).toString("base64").replace(/(.{64})/gu, "$1\n").trim();
  const bodyLines = body.split("\n");
  const fragment = bodyLines[0]!.slice(8, 40);
  return {
    text: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\nlater the log echoed: ${fragment} (end)`,
    bodyLines,
    fragment
  };
}

const originalExec = RegExp.prototype.exec;
afterEach(() => {
  RegExp.prototype.exec = originalExec;
});

describe("private-key body windows with RegExp.prototype.exec replaced", () => {
  it("still masks the key body and a fragment of it echoed elsewhere", () => {
    const { text, bodyLines, fragment } = keyShapedText();
    RegExp.prototype.exec = function exec(): RegExpExecArray | null {
      return null;
    } as typeof originalExec;
    let out: string;
    try {
      out = redactSecretsInText(text);
    } finally {
      RegExp.prototype.exec = originalExec;
    }
    expect(out.includes(fragment)).toBe(false);
    for (const line of bodyLines) expect(out.includes(line)).toBe(false);
    expect(out).toContain("[redacted private key]");
  });

  it("control: masks the same text with the built-in exec in place", () => {
    const { text, bodyLines, fragment } = keyShapedText();
    const out = redactSecretsInText(text);
    expect(out.includes(fragment)).toBe(false);
    for (const line of bodyLines) expect(out.includes(line)).toBe(false);
  });
});
