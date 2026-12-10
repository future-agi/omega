import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_LAST_REFRESH_META, readCodexCredential } from "./foreign-readers.js";

describe("readCodexCredential (read-only reuse)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-codex-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("prefers a stored OPENAI_API_KEY (the sanctioned path), file untouched", async () => {
    const file = path.join(dir, "auth.json");
    writeFileSync(file, JSON.stringify({ OPENAI_API_KEY: "sk-openai-REUSEDkey1234", auth_mode: "apiKey" }), "utf8");
    const before = readFileSync(file, "utf8");
    const result = await readCodexCredential({ authPath: file });
    expect(result.ok).toBe(true);
    expect(result.credential?.vendor).toBe("openai");
    expect(result.credential?.authMode).toBe("apiKey");
    expect(result.credential?.secret.reveal()).toBe("sk-openai-REUSEDkey1234");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it.each(["chatgpt", "chatgptAuthTokens"] as const)(
    "imports %s Codex OAuth tokens without modifying the file or exposing tokens in diagnostics",
    async (authMode) => {
      const file = path.join(dir, "auth.json");
      const before = JSON.stringify({
        auth_mode: authMode,
        last_refresh: "2026-07-09T11:55:00.000Z",
        tokens: {
          access_token: "chatgpt-tok",
          refresh_token: "refresh-tok",
          account_id: "acc_1"
        }
      });
      writeFileSync(file, before, "utf8");
      const result = await readCodexCredential({ authPath: file });
      expect(result.ok).toBe(true);
      expect(result.credential?.vendor).toBe("openai");
      expect(result.credential?.authMode).toBe("oauth");
      expect(result.credential?.secret.reveal()).toBe("chatgpt-tok");
      expect(result.credential?.refreshToken?.reveal()).toBe("refresh-tok");
      expect(result.credential?.source).toBe("reuse");
      expect(result.credential?.meta?.chatgptAccountId).toBe("acc_1");
      expect(result.credential?.meta?.[CODEX_LAST_REFRESH_META]).toBe("2026-07-09T11:55:00.000Z");
      const diagnostics = `${JSON.stringify(result)}\n${inspect(result)}`;
      expect(diagnostics).not.toContain("chatgpt-tok");
      expect(diagnostics).not.toContain("refresh-tok");
      expect(readFileSync(file, "utf8")).toBe(before);
    }
  );

  it("parses the ChatGPT account id from id_token when Codex auth has no account_id field", async () => {
    const file = path.join(dir, "auth.json");
    const idTokenPayload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_from_jwt" } })
    ).toString("base64url");
    writeFileSync(
      file,
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          access_token: "chatgpt-tok",
          id_token: `eyJhbGciOiJub25lIn0.${idTokenPayload}.sig`
        }
      }),
      "utf8"
    );
    const before = readFileSync(file, "utf8");
    const result = await readCodexCredential({ authPath: file });
    expect(result.ok).toBe(true);
    expect(result.credential?.meta?.chatgptAccountId).toBe("acct_from_jwt");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("uses an explicit home instead of an ambient CODEX_HOME", async () => {
    const explicitHome = path.join(dir, "explicit-home");
    const ambientCodexHome = path.join(dir, "ambient-codex-home");
    mkdirSync(path.join(explicitHome, ".codex"), { recursive: true });
    mkdirSync(ambientCodexHome, { recursive: true });
    writeFileSync(path.join(explicitHome, ".codex", "auth.json"), JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "explicit-home-token", account_id: "acct_explicit" }
    }));
    writeFileSync(path.join(ambientCodexHome, "auth.json"), JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "ambient-token", account_id: "acct_ambient" }
    }));
    vi.stubEnv("CODEX_HOME", ambientCodexHome);

    const result = await readCodexCredential({ home: explicitHome });

    expect(result.ok).toBe(true);
    expect(result.credential?.secret.reveal()).toBe("explicit-home-token");
  });
});
