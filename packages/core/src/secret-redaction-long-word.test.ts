import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redactSecretsInText } from "./secret-redaction.js";

// The command-line rule (`--password <value>`) looks at each word once. Nothing here is a real credential.
const generated = `7${randomBytes(12).toString("base64url").replace(/[-_]/g, "Q")}xK4`;
const mark = "[REDACTED:secret.assigned-value]";

describe("a very long word next to the command-line rule", () => {
  it("is read in a time that grows with its length", () => {
    const word = "token_".repeat(40_000); // 240,000 characters: a minute when every ending of the name is tried
    const startedAt = performance.now();
    const masked = redactSecretsInText(`${word} ${word} --password ${generated} ${word}`);
    expect(masked === `${word} ${word} --password ${mark} ${word}`).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(4_000);
  }, 20_000);

  it.each([
    ["a flag", `omega login --password ${generated}`, `omega login --password ${mark}`],
    ["one dash", `tool -api-key ${generated} x`, `tool -api-key ${mark} x`],
    [
      "a name with more after it",
      `set aws_secret_access_key_id2 ${generated}`,
      `set aws_secret_access_key_id2 ${mark}`,
    ],
    ["quotes", `my.auth-key "${generated}"`, `my.auth-key "${mark}"`],
    [
      "the same pair twice",
      `--token ${generated} --token ${generated}`,
      `--token ${mark} --token ${mark}`,
    ],
    ["a word that only looks like it", `tokenizer ${generated}`, `tokenizer ${generated}`],
    ["a count", "max_tokens 40961234", "max_tokens 40961234"],
  ])("still finds the same: %s", (_name, text, masked) => {
    expect(redactSecretsInText(text)).toBe(masked);
  });
});
