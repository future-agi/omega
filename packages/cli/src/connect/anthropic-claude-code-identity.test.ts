// F-L04-03, decision D1: Connect never sends a Claude subscription token and holds no Claude Code
// OAuth client. A Claude token an earlier Omega stored is skipped, and the resolver says what to use
// instead. Construction only: no request is sent.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveConnectBackend } from "./backend.js";
import { CONNECT_OAUTH_PROVIDERS } from "./providers.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore } from "./store.js";

// Claude Code's own OAuth client id, which Omega used to present as its own.
const CLAUDE_CODE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

describe("Connect and Claude subscription tokens", () => {
  let home: string;
  let store: OmegaConnectStore;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-connect-d1-"));
    store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-LEGACY", "anthropic-oauth"),
      refreshToken: new RedactedSecret("sk-ant-ort01-LEGACY", "anthropic-refresh"),
      source: "login"
    });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("a stored Claude token is never used: with no other credential, resolution fails and names both supported routes", async () => {
    const resolved = await resolveConnectBackend({ vendor: "anthropic", store, env: {} as NodeJS.ProcessEnv });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.reason).toContain("omega login claude");
    expect(resolved.reason).toContain("--provider claude-code");
  });

  it("with ANTHROPIC_API_KEY set, the key is used and the stored Claude token is not", async () => {
    const resolved = await resolveConnectBackend({
      vendor: "anthropic",
      store,
      env: { ANTHROPIC_API_KEY: "sk-ant-api03-ENV" } as NodeJS.ProcessEnv
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.authMode).toBe("apiKey");
    expect(resolved.source).toBe("env");
  });

  it("Connect holds no Anthropic OAuth client: no entry, no Claude Code client id, no claude.ai authorize URL", () => {
    expect(CONNECT_OAUTH_PROVIDERS.anthropic).toBeUndefined();
    const all = JSON.stringify(CONNECT_OAUTH_PROVIDERS);
    expect(all).not.toContain(CLAUDE_CODE_CLIENT_ID);
    expect(all).not.toContain("claude.ai/oauth");
  });
});
