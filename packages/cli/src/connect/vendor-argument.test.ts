import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand, loginCommand, type AuthCommandIo } from "../auth-command.js";
import { OmegaConnectStore } from "./store.js";
import { knownVendorTokens, looksLikePastedCredential, resolveVendorArgument } from "./vendor-argument.js";

function capture(): { stdout: { write(v: string): boolean }; text: () => string } {
  const buf: string[] = [];
  return { stdout: { write: (v: string) => (buf.push(v), true) }, text: () => buf.join("") };
}

const REAL_KEY = "sk-ant-api03-REALkeythatmustsurvive";

describe("looksLikePastedCredential", () => {
  it.each(["sk-", "pk-", "rk_", "sk_live_", "sk_test_", "whsec_", "ghp_", "gho_", "glpat-", "xoxb-", "AKIA", "ASIA", "AIza", "hf_"])(
    "knows a key by its first letters %s, with no digit in it",
    (start) => {
      const letters = ["QWZXKVJPYT", "RMNGHSKVJP"].join("");
      expect(looksLikePastedCredential(letters)).toBe(false);
      expect(looksLikePastedCredential(`${start}${letters}`)).toBe(true);
      expect(looksLikePastedCredential(`${start}${letters}`.toLowerCase())).toBe(true);
    },
  );
});

describe("resolveVendorArgument", () => {
  it("reports 'none' when no vendor is named, so the documented default still applies", () => {
    expect(resolveVendorArgument([])).toEqual({ kind: "none" });
    expect(resolveVendorArgument(["--api-key"])).toEqual({ kind: "none" });
    expect(resolveVendorArgument(["--oauth", "--reuse"])).toEqual({ kind: "none" });
  });

  it("resolves every documented vendor id and alias, as a positional and as a flag", () => {
    for (const token of knownVendorTokens()) {
      expect(resolveVendorArgument([token]).kind, `positional ${token}`).toBe("vendor");
      expect(resolveVendorArgument([`--${token}`]).kind, `flag --${token}`).toBe("vendor");
    }
  });

  it("reports an unrecognised token in vendor position as UNKNOWN, never as the default", () => {
    expect(resolveVendorArgument(["invalid-vendor", "--api-key", "--key", "x"])).toEqual({
      kind: "unknown",
      token: "invalid-vendor"
    });
    expect(resolveVendorArgument(["anthropc"])).toEqual({ kind: "unknown", token: "anthropc" });
  });

  it("never reads the VALUE of a value-taking flag as a vendor", () => {
    // A pasted key that happens to spell an alias must not select that alias.
    expect(resolveVendorArgument(["--api-key", "--key", "claude"])).toEqual({ kind: "none" });
    expect(resolveVendorArgument(["--key", "gemini-secret", "--api-key"])).toEqual({ kind: "none" });
    // …but an explicit vendor alongside such a key still resolves.
    expect(resolveVendorArgument(["openai", "--api-key", "--key", "claude"])).toEqual({
      kind: "vendor",
      vendor: "openai"
    });
  });
});

describe("credential commands refuse an unknown vendor before writing (OMEGA-QA-033)", () => {
  let home: string;
  let storeFile: string;

  const io = (extra: Partial<AuthCommandIo> = {}): AuthCommandIo => ({
    stdout: capture().stdout,
    env: {} as NodeJS.ProcessEnv,
    store: new OmegaConnectStore({ dir: home }),
    isTty: false,
    ...extra
  });

  const storeDigest = (): string => createHash("sha256").update(readFileSync(storeFile)).digest("hex");

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-vendor-arg-"));
    storeFile = path.join(home, "connect.json");
    // Seed a real credential; every case below must leave it byte-identical.
    const code = await authCommand(["login", "--anthropic", "--api-key", "--key", REAL_KEY], io());
    expect(code).toBe(0);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("`omega login invalid-vendor --api-key --key X` exits non-zero and leaves the store byte-identical", async () => {
    const before = storeDigest();
    const out = capture();
    const code = await loginCommand(["invalid-vendor", "--api-key", "--key", "qa-invalid"], {
      ...io(),
      stdout: out.stdout
    });

    expect(code).not.toBe(0);
    expect(out.text()).toContain("Unsupported vendor 'invalid-vendor'");
    expect(out.text()).not.toContain("Stored anthropic API key");
    // The refusal must name what IS supported, so the operator can fix the typo from the message.
    for (const vendor of ["anthropic", "openai", "google"]) {
      expect(out.text()).toContain(vendor);
    }
    expect(storeDigest()).toBe(before);
    const config = await new OmegaConnectStore({ dir: home }).load();
    expect(config.credentials.anthropic?.secret.reveal()).toBe(REAL_KEY);
  });

  it("`omega auth login invalid-vendor …` is refused on the same terms", async () => {
    const before = storeDigest();
    const out = capture();
    const code = await authCommand(["login", "anthropc", "--api-key", "--key", "qa-invalid"], {
      ...io(),
      stdout: out.stdout
    });
    expect(code).not.toBe(0);
    expect(out.text()).toContain("Unsupported vendor 'anthropc'");
    expect(storeDigest()).toBe(before);
  });

  it("`omega auth logout invalid-vendor` refuses instead of clearing the default vendor", async () => {
    const before = storeDigest();
    const out = capture();
    const code = await authCommand(["logout", "invalid-vendor"], { ...io(), stdout: out.stdout });
    expect(code).not.toBe(0);
    expect(out.text()).toContain("Unsupported vendor 'invalid-vendor'");
    expect(storeDigest()).toBe(before);
  });

  it.each([
    ["chatgpt", "omega login openai-chatgpt"],
    ["gpt-4o", "omega login openai"],
    ["claude-sonnet-4-5", "omega login anthropic"],
    ["gemini-3-pro", "omega login google"],
    ["status", "omega auth status"],
    ["sk-ant-api03-0123456789abcdef", "omega login anthropic"]
  ])("`omega login %s` still exits 2, names the command that was meant, and repeats the word only when it is no key", async (word, command) => {
    const out = capture();
    expect(await loginCommand([word], { ...io(), stdout: out.stdout })).toBe(2);
    const lines = out.text().split("\n");
    expect(lines[0]).toContain("Unsupported vendor");
    expect(lines[1]).toContain(command);
    expect(out.text().includes(`'${word}'`)).toBe(!word.startsWith("sk-"));
  });

  it("a key that spells a vendor alias does not silently re-target the write", async () => {
    // `--key claude-…` names no vendor; the command still uses the documented anthropic default.
    const out = capture();
    const code = await loginCommand(["--api-key", "--key", "claude-not-a-vendor-selector"], {
      ...io(),
      stdout: out.stdout
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("Stored anthropic API key");
  });

  it("the supported vendors still write normally (the guard is not a blanket refusal)", async () => {
    const out = capture();
    const code = await loginCommand(["openai", "--api-key", "--key", "sk-openai-test-1234"], {
      ...io(),
      stdout: out.stdout
    });
    expect(code).toBe(0);
    const config = await new OmegaConnectStore({ dir: home }).load();
    expect(config.credentials.openai?.secret.reveal()).toBe("sk-openai-test-1234");
    // …and the pre-existing anthropic credential is untouched.
    expect(config.credentials.anthropic?.secret.reveal()).toBe(REAL_KEY);
  });
});
