import { describe, expect, it } from "vitest";
import { safeTuiText } from "./error-safety.js";
import { createAuthSlashCommands } from "../auth-surface.js";
import { isCredentialKeyName } from "../credential-value.js";

// Deliberately fake secrets: none needs a vendor prefix or entropy to require protection.
const MULTIWORD_CREDENTIALS = [
  ["password", "correct horse battery staple"],
  ["passphrase", "omega-fixture amber violet orchard"],
  ["passphrases", "omega-fixture maple cedar birch"],
  ["token", "two words"]
] as const;

describe("TUI multiword credential safety", () => {
  it.each(MULTIWORD_CREDENTIALS)("redacts every word under the %s JSON key", (key, secret) => {
    const safe = safeTuiText(JSON.stringify({ [key]: secret }));
    for (const word of secret.split(/\s+/u)) expect(safe).not.toContain(word);
    expect(JSON.parse(safe)).toEqual({ [key]: "[redacted]" });
  });

  it.each(MULTIWORD_CREDENTIALS)("keeps the same %s sentence under an innocuous JSON key", (_key, sentence) => {
    const receipt = { message: sentence, detail: sentence };
    expect(JSON.parse(safeTuiText(JSON.stringify(receipt)))).toEqual(receipt);
  });

  it.each([" ", "\t", "\n", "\u00a0"])("does not treat whitespace %j as proof of safety", (separator) => {
    const safe = safeTuiText(JSON.stringify({ password: ["correct", "horse", "battery", "staple"].join(separator) }));
    for (const word of ["correct", "horse", "battery", "staple"]) expect(safe).not.toContain(word);
    expect(JSON.parse(safe)).toEqual({ password: "[redacted]" });
  });

  it("keeps the credential-key context through nested arrays", () => {
    const safe = safeTuiText(JSON.stringify({ auth: { credentials: ["correct horse battery staple", "<file>"] } }));
    for (const word of ["correct", "horse", "battery", "staple"]) expect(safe).not.toContain(word);
    expect(JSON.parse(safe)).toEqual({ auth: { credentials: ["[redacted]", "<file>"] } });
  });

  it.each(["passphrase", "passphrases"])("redacts a single-token %s assignment in free text", (key) => {
    const secret = "omega-fixture-apricot";
    const safe = safeTuiText(`${key}=${secret}`);
    for (const word of secret.split(/\s+/u)) expect(safe).not.toContain(word);
    expect(safe).toBe(`${key}=[redacted]`);
  });
});

describe("TUI login command templates", () => {
  it("keeps both API-key commands in the real /login --json receipt verbatim", async () => {
    const output: string[] = [];
    const { login } = createAuthSlashCommands<void>({
      io: { stdout: { write(text: string): boolean { output.push(text); return true; } } },
      json: false,
      workspaceRoot: "/omega-fixture-workspace",
      getProviderId: () => "echo",
      getModel: () => "echo",
      getBackend: () => undefined
    });
    await login.run("/login --json", undefined);
    const raw = output.join("");
    const commands = [
      "omega auth login --anthropic --api-key",
      "omega auth login --openai --api-key"
    ];
    expect(JSON.parse(raw).auth.commands.apiKey).toEqual(commands);
    const safe = safeTuiText(raw);
    for (const command of commands) expect(safe).toContain(command);
    expect(JSON.parse(safe)).toEqual(JSON.parse(raw));
  });

  describe.each(["apiKey", "password", "passphrase"])("under %s", (key) => {
    it.each([
      "omega auth login --api-key sk-fixture-abcdefghijklmnop1234",
      "omega auth login --api-key=sk-fixture",
      "omega auth login --api-key correct horse",
      "Run omega auth login --api-key now",
      "npx omega auth login --api-key",
      "omega correct horse battery staple",
      "omega auth login --api-key\tsk-fixture",
      "OMEGA auth login --api-key",
      "omega auth login --api-key --x9",
      "correct horse battery staple",
      "omega --api-key",
      "omega auth2 --api-key",
      "omega auth login -k",
      "omega auth login --api-key <file>",
      'omega auth login --api-key "fixture"',
      "omega auth login --api-key now",
      "omega  auth login --api-key",
      "omega auth login  --api-key",
      "omega auth login --api-key ",
      " omega auth login --api-key",
      '\"omega auth login --api-key\"',
      "omega auth login\t--api-key",
      "omega auth login\n--api-key",
      "omega auth login\u00a0--api-key",
      "omega auth login\u2003--api-key",
      "omega auth login\n --api-key",
      "omega auth login --api-key\n",
      "omega auth login --api-key\t",
      "omega auth login --api-key\u00a0",
      "\tomega auth login --api-key",
      `omega ${"a".repeat(111)} --x`
    ])("hides the entire non-template %j", (value) => {
      expect(JSON.parse(safeTuiText(JSON.stringify({ [key]: value })))).toEqual({ [key]: "[redacted]" });
    });
  });
});

const PASSPHRASE_KEY_SPELLINGS = [
  "passphrase",
  "passphrases",
  "pass_phrase",
  "PASS-PHRASE",
  "PASS_PHRASE",
  "pass-phrase",
  "pass-phrases",
  "pass_phrases",
  "PASS_PHRASES",
  "PASSPHRASECRET"
] as const;

describe("TUI passphrase key path consistency", () => {
  describe.each(PASSPHRASE_KEY_SPELLINGS)("%s", (key) => {
    it.each([
      ["assignment", `${key}=omega-fixture-apricot`],
      ["escaped assignment", String.raw`{\"${key}\":\"omega-fixture-apricot\"}`],
      ["argv", `--${key} omega-fixture-apricot`]
    ])("redacts the single-token %s", (_path, text) => {
      const safe = safeTuiText(text);
      expect(safe).not.toContain("omega-fixture-apricot");
      expect(safe).toContain("[redacted]");
      expect(safe).toContain(key);
    });

    it("classifies and redacts the JSON key", () => {
      expect(isCredentialKeyName(key)).toBe(true);
      expect(JSON.parse(safeTuiText(JSON.stringify({ [key]: "omega-fixture-apricot" })))).toEqual({ [key]: "[redacted]" });
    });
  });
});
