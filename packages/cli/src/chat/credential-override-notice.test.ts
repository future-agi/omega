import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { providerCredential } from "../connect/provider-credential.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { credentialOverrideNotice } from "./credential-override-notice.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-credential-notice-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function save(credentials: Record<string, unknown>): void {
  writeFileSync(path.join(home, "connect.json"), JSON.stringify({ credentials }), { mode: 0o600 });
}
const env = (keys: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  OMEGA_HOME: home,
  ...keys,
});
const openaiKey = { OPENAI_API_KEY: "environment-key" };

describe("credentialOverrideNotice", () => {
  it("names the variable or the key file, and no part of a key", () => {
    save({ openai: { secret: "saved-key", source: "manual" } });
    expect(credentialOverrideNotice({ vendor: "openai", source: "env" }, env(openaiKey))).toBe(
      "using OPENAI_API_KEY from the environment; your saved default account is not used",
    );
    const keyFile = path.join(home, "openai.key");
    writeFileSync(keyFile, "file-key", { mode: 0o600 });
    expect(credentialOverrideNotice({ vendor: "openai", source: "key-file" }, env())).toBe(
      `using ${keyFile} from the key file; your saved default account is not used`,
    );
  });

  it("is silent when the request runs on the saved account, or nothing is saved", () => {
    expect(
      credentialOverrideNotice({ vendor: "openai", source: "env" }, env(openaiKey)),
    ).toBeUndefined();
    save({ openai: { secret: "saved-key", source: "manual" } });
    expect(
      credentialOverrideNotice({ vendor: "openai", source: "store" }, env(openaiKey)),
    ).toBeUndefined();
    expect(credentialOverrideNotice(undefined, env(openaiKey))).toBeUndefined();
  });
});

describe("resolveChatBackend says which credential the route uses", () => {
  const credential = async (args: readonly string[], keys: Record<string, string>) => {
    const resolved = await resolveChatBackend({ env: env(keys) }, args);
    if (!resolved.ok) throw new Error(resolved.message);
    const { vendor, source } = providerCredential(resolved.provider) ?? {};
    return { vendor, source };
  };

  it("for --backend, --model <provider>/<model> and --model auto", async () => {
    save({ openai: { secret: "saved-key", source: "manual" } });
    for (const args of [
      ["--backend", "openai"],
      ["--model", "openai/gpt-4o"],
      ["--model", "auto"],
    ]) {
      expect(await credential(args, openaiKey), args.join(" ")).toEqual({
        vendor: "openai",
        source: "env",
      });
      expect(await credential(args, {}), args.join(" ")).toEqual({
        vendor: "openai",
        source: "store",
      });
    }
  });

  it("names the saved sign-in when it is used although a key is set", async () => {
    save({
      anthropic: {
        vendor: "anthropic",
        authMode: "oauth",
        secret: "saved-sign-in",
        source: "login",
      },
    });
    expect(await credential(["--backend", "anthropic"], { ANTHROPIC_API_KEY: "key" })).toEqual({
      vendor: "anthropic",
      source: "store",
    });
  });
});
