// Anthropic Claude Pro/Max OAuth PKCE S256 support in Connect:
// - CONNECT_OAUTH_PROVIDERS.anthropic uses claude.ai/oauth/authorize and console.anthropic.com/v1/oauth/token
//   with zero embedded client secrets;
// - a stored Anthropic OAuth credential resolves actively as authMode: "oauth";
// - when no OAuth credential is stored, ANTHROPIC_API_KEY env fallback resolves as authMode: "apiKey".
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveConnectBackend } from "./backend.js";
import { CONNECT_OAUTH_PROVIDERS } from "./providers.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore } from "./store.js";

describe("Connect and Anthropic OAuth PKCE credentials", () => {
  let home: string;
  let store: OmegaConnectStore;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-connect-anthropic-oauth-"));
    store = new OmegaConnectStore({ dir: home });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-TEST", "anthropic-oauth"),
      refreshToken: new RedactedSecret("sk-ant-ort01-TEST", "anthropic-refresh"),
      source: "login"
    });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("a stored Anthropic OAuth credential resolves actively as authMode oauth", async () => {
    const resolved = await resolveConnectBackend({ vendor: "anthropic", store, env: {} as NodeJS.ProcessEnv });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.authMode).toBe("oauth");
    expect(resolved.source).toBe("store");
  });

  it("with no stored OAuth token, ANTHROPIC_API_KEY resolves as authMode apiKey", async () => {
    await store.clearCredential("anthropic");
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

  it("Connect registers Anthropic OAuth PKCE S256 with claude.ai authorize and console.anthropic.com token endpoints and no client secret", () => {
    const anthro = CONNECT_OAUTH_PROVIDERS.anthropic;
    expect(anthro).toBeDefined();
    expect(anthro!.authorizeUrl).toBe("https://claude.ai/oauth/authorize");
    expect(anthro!.tokenUrl).toBe("https://console.anthropic.com/v1/oauth/token");
    expect(anthro!.headlessMode).toBe("code-paste");
    expect(JSON.stringify(anthro)).not.toMatch(/client_secret|clientSecret/i);
  });
});
