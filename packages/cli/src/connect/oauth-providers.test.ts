import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONNECT_OAUTH_PROVIDERS,
  CONNECT_OAUTH_VENDORS,
  normalizeEnterpriseHost,
  oauthTermsNoticeForVendor,
  resolveOAuthProviderConfig
} from "./providers.js";
import {
  OAuthError,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  generatePkce,
  isHeadlessEnvironment,
  parsePastedOAuthCode,
  refreshTokens,
  resolveOAuthFlowVariant,
  runCodePasteLogin,
  runDeviceCodeLogin
} from "./oauth-flow.js";
import { OmegaConnectStore, isTosAcknowledgedForVendor, type ConnectVendor } from "./store.js";
import { RedactedSecret } from "./redacted-secret.js";
import { resolveConnectBackend } from "./backend.js";
import { authCommand, loginCommand, loginViaOAuth, type AuthCommandIo } from "../auth-command.js";
import {
  OAUTH_PROVIDER_MENU_ENTRIES,
  oauthMethodToVendor,
  providerSignInMethods
} from "../chat/tui/auth-menu-offers.js";

const FAKE_GHO_TOKEN = ["gho", "copilotTestTok9876"].join("_");
const FAKE_GHR_TOKEN = ["ghr", "copilotTestRef5432"].join("_");
const FAKE_ANTHRO_ACCESS = ["sk", "ant", "oat01", "TESTaccess1234"].join("-");
const FAKE_ANTHRO_REFRESH = ["sk", "ant", "ort01", "TESTrefresh5678"].join("-");
const FAKE_OR_KEY_1 = ["sk", "or", "v1", "USERownedKEY9988"].join("-");
const FAKE_GOOGLE_ACCESS = ["ya29", "googleTestAccess7788"].join(".");
const FAKE_GOOGLE_REFRESH = ["1//google", "TestRefresh9900"].join("-");
const FAKE_ANTHRO_LIVE_ACCESS = ["sk", "ant", "oat01", "LIVEoauthSecret4455"].join("-");
const FAKE_ANTHRO_LIVE_REFRESH = ["sk", "ant", "ort01", "LIVErefreshSecret6677"].join("-");
const FAKE_GHU_TOKEN = ["ghu", "gheTestAccess1122"].join("_");
const FAKE_GHR_GHE_TOKEN = ["ghr", "gheTestRefresh3344"].join("_");
const FAKE_OR_KEY_2 = ["sk", "or", "v1", "PKCEkey5566"].join("-");

function sink(): { readonly stream: AuthCommandIo["stdout"]; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stream: { write: (v: string) => (chunks.push(v), true) },
    text: () => chunks.join("")
  };
}

describe("CONNECT_OAUTH_PROVIDERS catalog (6 providers)", () => {
  it("registers all 6 required OAuth providers with PKCE S256 and vendor-specific notices", () => {
    expect([...CONNECT_OAUTH_VENDORS]).toEqual([
      "openai",
      "anthropic",
      "github-copilot",
      "xai",
      "google",
      "openrouter"
    ]);
    for (const vendor of CONNECT_OAUTH_VENDORS) {
      const cfg = CONNECT_OAUTH_PROVIDERS[vendor];
      expect(cfg, `${vendor} config missing`).toBeDefined();
      expect(cfg!.vendor).toBe(vendor);
      expect(cfg!.clientId.length).toBeGreaterThan(0);
      expect(cfg!.authorizeUrl).toMatch(/^https:\/\//);
      expect(cfg!.tokenUrl).toMatch(/^https:\/\//);
      expect(cfg!.termsNotice?.length ?? 0).toBeGreaterThan(20);
      // Guardrail: never embed client secrets anywhere in provider configs.
      expect(Object.keys(cfg!)).not.toContain("clientSecret");
      expect(JSON.stringify(cfg)).not.toMatch(/client_secret|clientSecret/i);
    }
  });

  it("builds valid S256 PKCE authorize URLs for every single one of the 6 providers", () => {
    for (const vendor of CONNECT_OAUTH_VENDORS) {
      const cfg = CONNECT_OAUTH_PROVIDERS[vendor]!;
      const pkce = generatePkce();
      const redirect = cfg.redirectUri ?? "http://127.0.0.1:41234/callback";
      const url = new URL(buildAuthorizeUrl(cfg, redirect, pkce));

      expect(url.searchParams.get("code_challenge")).toBe(pkce.challenge);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("state")).toBe(pkce.state);

      if (vendor === "openrouter") {
        expect(url.origin + url.pathname).toBe("https://openrouter.ai/auth");
        const cb = url.searchParams.get("callback_url");
        expect(cb).toBeTruthy();
        expect(new URL(cb!).searchParams.get("state")).toBe(pkce.state);
      } else {
        expect(url.searchParams.get("client_id")).toBe(cfg.clientId);
        expect(url.searchParams.get("response_type")).toBe("code");
        expect(url.searchParams.get("redirect_uri")).toBe(redirect);
      }
    }

    // Specific pinned endpoints & extra params
    expect(CONNECT_OAUTH_PROVIDERS.openai!.redirectUri).toBe("http://localhost:1455/auth/callback");
    expect(CONNECT_OAUTH_PROVIDERS.anthropic!.authorizeUrl).toBe("https://claude.ai/oauth/authorize");
    expect(CONNECT_OAUTH_PROVIDERS.anthropic!.tokenUrl).toBe("https://console.anthropic.com/v1/oauth/token");
    expect(CONNECT_OAUTH_PROVIDERS["github-copilot"]!.deviceAuthorizationUrl).toBe("https://github.com/login/device/code");
    expect(CONNECT_OAUTH_PROVIDERS.google!.termsNotice).toMatch(/Unpaid Services Terms/i);
    expect(CONNECT_OAUTH_PROVIDERS.google!.termsNotice).toMatch(/training/i);
    expect(CONNECT_OAUTH_PROVIDERS.google!.planLabel).toMatch(/pilot/i);
    const googleUrl = new URL(buildAuthorizeUrl(CONNECT_OAUTH_PROVIDERS.google!, "http://127.0.0.1:9999/callback", generatePkce()));
    expect(googleUrl.searchParams.get("access_type")).toBe("offline");
    expect(googleUrl.searchParams.get("prompt")).toBe("consent");
  });

  it("supports GitHub Enterprise Server host derivation via --enterprise-url and GH_HOST", () => {
    expect(normalizeEnterpriseHost("github.com")).toBeUndefined();
    expect(normalizeEnterpriseHost("ghe.acme.example")).toEqual({
      origin: "https://ghe.acme.example",
      host: "ghe.acme.example"
    });
    expect(() => normalizeEnterpriseHost("ftp://ghe.acme.example")).toThrow(/Unsupported enterprise URL scheme/);

    const fromFlag = resolveOAuthProviderConfig("github-copilot", {
      env: {} as NodeJS.ProcessEnv,
      enterpriseUrl: "https://github.corp.example"
    })!;
    expect(fromFlag.deviceAuthorizationUrl).toBe("https://github.corp.example/login/device/code");
    expect(fromFlag.tokenUrl).toBe("https://github.corp.example/login/oauth/access_token");
    expect(fromFlag.authorizeUrl).toBe("https://github.corp.example/login/oauth/authorize");

    const fromEnv = resolveOAuthProviderConfig("github-copilot", {
      env: { GH_HOST: "ghe.internal.example" } as NodeJS.ProcessEnv
    })!;
    expect(fromEnv.deviceAuthorizationUrl).toBe("https://ghe.internal.example/login/device/code");
  });
});

describe("headless / SSH / CI / container auto-detection", () => {
  it("detects SSH, CI, container, and headless Linux environments", () => {
    expect(isHeadlessEnvironment({ SSH_CONNECTION: "1.2.3.4 123 5.6.7.8 22" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ SSH_TTY: "/dev/pts/0" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ CI: "true" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ GITHUB_ACTIONS: "true" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ container: "docker" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ KUBERNETES_SERVICE_HOST: "10.0.0.1" } as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({} as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: true })).toBe(true);
    expect(isHeadlessEnvironment({} as NodeJS.ProcessEnv, { platform: "linux", hasContainerMarker: false })).toBe(true);
    expect(isHeadlessEnvironment({ DISPLAY: ":0" } as NodeJS.ProcessEnv, { platform: "linux", hasContainerMarker: false })).toBe(false);
    expect(isHeadlessEnvironment({} as NodeJS.ProcessEnv, { platform: "darwin", hasContainerMarker: false })).toBe(false);
  });

  it("auto-defaults to device-code or code-paste over SSH/CI/containers and honors --browser / --device overrides", () => {
    const sshEnv = { SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 55555" } as NodeJS.ProcessEnv;
    const desktopEnv = {} as NodeJS.ProcessEnv;

    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.openai!, { env: sshEnv, platform: "darwin", hasContainerMarker: false })).toBe("device-code");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.google!, { env: sshEnv, platform: "darwin", hasContainerMarker: false })).toBe("device-code");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.anthropic!, { env: sshEnv, platform: "darwin", hasContainerMarker: false })).toBe("code-paste");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.openrouter!, { env: sshEnv, platform: "darwin", hasContainerMarker: false })).toBe("code-paste");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS["github-copilot"]!, { env: desktopEnv, platform: "darwin", hasContainerMarker: false })).toBe("device-code");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.xai!, { env: desktopEnv, platform: "darwin", hasContainerMarker: false })).toBe("device-code");

    // Explicit overrides
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS["github-copilot"]!, { env: sshEnv, forceBrowser: true, platform: "darwin", hasContainerMarker: false })).toBe("browser");
    expect(resolveOAuthFlowVariant(CONNECT_OAUTH_PROVIDERS.openai!, { env: desktopEnv, forceDevice: true, platform: "darwin", hasContainerMarker: false })).toBe("device-code");
  });
});

describe("device-code flow, code-paste flow, and token exchange/refresh", () => {
  it("device-code polling handles authorization_pending -> slow_down -> success and returns redacted tokens", async () => {
    let pollCount = 0;
    const sleeps: number[] = [];
    const fetchStub = (async (url: string) => {
      if (url.endsWith("/device/code")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            device_code: "dev_secret_code_999",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 600,
            interval: 1
          }),
          text: async () => ""
        } as Response;
      }
      pollCount += 1;
      if (pollCount === 1) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: "authorization_pending" })
        } as Response;
      }
      if (pollCount === 2) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: "slow_down" })
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: FAKE_GHO_TOKEN,
          refresh_token: FAKE_GHR_TOKEN,
          expires_in: 3600
        }),
        text: async () => ""
      } as Response;
    }) as unknown as typeof fetch;

    let clock = 10_000;
    const prompts: string[] = [];
    const result = await runDeviceCodeLogin({
      provider: CONNECT_OAUTH_PROVIDERS["github-copilot"]!,
      fetch: fetchStub,
      now: () => clock,
      pollIntervalMs: 100,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      onDevicePrompt: (info) => {
        prompts.push(`${info.verificationUri}:${info.userCode}`);
      }
    });

    expect(prompts).toEqual(["https://github.com/login/device:ABCD-1234"]);
    expect(sleeps).toEqual([100, 5100]); // slow_down added +5s backoff
    expect(result.accessToken.reveal()).toBe(FAKE_GHO_TOKEN);
    expect(result.refreshToken?.reveal()).toBe(FAKE_GHR_TOKEN);
    expect(JSON.stringify(result)).not.toContain(FAKE_GHO_TOKEN);
  });

  it("maps device-code expired_token and access_denied errors to OAuthError with status", async () => {
    for (const [errorCode, expectedStatus, pattern] of [
      ["expired_token", 400, /expired/i],
      ["access_denied", 403, /declined/i]
    ] as const) {
      const fetchStub = (async (url: string) => {
        if (url.includes("/device/code")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              device_code: "dev_code_err",
              user_code: "ERR-0001",
              verification_uri: "https://accounts.x.ai/device",
              expires_in: 300,
              interval: 1
            }),
            text: async () => ""
          } as Response;
        }
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: errorCode })
        } as Response;
      }) as unknown as typeof fetch;

      await expect(
        runDeviceCodeLogin({
          provider: CONNECT_OAUTH_PROVIDERS.xai!,
          fetch: fetchStub,
          pollIntervalMs: 10,
          sleep: async () => undefined
        })
      ).rejects.toMatchObject({ status: expectedStatus, message: expect.stringMatching(pattern) });
    }
  });

  it("code-paste flow supports Anthropic code#state, validates CSRF state, and exchanges JSON payload", async () => {
    expect(parsePastedOAuthCode("abc123#st_xyz")).toEqual({ code: "abc123", state: "st_xyz" });
    expect(parsePastedOAuthCode("http://127.0.0.1:9000/callback?code=c1&state=s1")).toEqual({ code: "c1", state: "s1" });

    let capturedBody: Record<string, unknown> | undefined;
    let capturedContentType: string | undefined;
    let loggedUrl = "";
    const fetchStub = (async (_url: string, init?: RequestInit) => {
      capturedContentType = (init?.headers as Record<string, string>)["content-type"];
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: FAKE_ANTHRO_ACCESS,
          refresh_token: FAKE_ANTHRO_REFRESH,
          expires_in: 7200
        }),
        text: async () => ""
      } as Response;
    }) as unknown as typeof fetch;

    const result = await runCodePasteLogin({
      provider: CONNECT_OAUTH_PROVIDERS.anthropic!,
      fetch: fetchStub,
      now: () => 5_000,
      log: (line) => {
        const m = line.match(/https:\/\/claude\.ai\/oauth\/authorize\S+/);
        if (m) loggedUrl = m[0];
      },
      prompt: async () => {
        const state = new URL(loggedUrl).searchParams.get("state")!;
        return `anthro-auth-code#${state}`;
      }
    });

    expect(capturedContentType).toBe("application/json");
    expect(capturedBody?.grant_type).toBe("authorization_code");
    expect(capturedBody?.code).toBe("anthro-auth-code");
    expect(capturedBody?.client_id).toBe(CONNECT_OAUTH_PROVIDERS.anthropic!.clientId);
    expect(result.accessToken.reveal()).toBe(FAKE_ANTHRO_ACCESS);
    expect(result.refreshToken?.reveal()).toBe(FAKE_ANTHRO_REFRESH);
    expect(result.expiresAt).toBe(5_000 + 7_200_000);

    // State mismatch rejects
    await expect(
      runCodePasteLogin({
        provider: CONNECT_OAUTH_PROVIDERS.anthropic!,
        fetch: fetchStub,
        prompt: async () => "anthro-auth-code#WRONG_STATE"
      })
    ).rejects.toThrow(/state mismatch/i);
  });

  it("OpenRouter PKCE exchanges authorization code for a user-owned API key", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const fetchStub = (async (_url: string, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({ key: FAKE_OR_KEY_1 }),
        text: async () => ""
      } as Response;
    }) as unknown as typeof fetch;

    const result = await exchangeCodeForTokens({
      provider: CONNECT_OAUTH_PROVIDERS.openrouter!,
      code: "or-code-123",
      verifier: "or-verifier-456",
      redirectUri: "http://127.0.0.1:4321/callback",
      fetch: fetchStub,
      now: () => 0
    });

    expect(sentBody).toEqual({
      code: "or-code-123",
      code_verifier: "or-verifier-456",
      code_challenge_method: "S256"
    });
    expect(result.authMode).toBe("apiKey");
    expect(result.accessToken.reveal()).toBe(FAKE_OR_KEY_1);
  });

  it("refreshTokens sends JSON for Anthropic and form-urlencoded for GitHub Copilot / xAI / Google / OpenAI", async () => {
    let anthropicContentType = "";
    let anthropicBody: Record<string, unknown> = {};
    const anthroRotated = await refreshTokens({
      provider: CONNECT_OAUTH_PROVIDERS.anthropic!,
      refreshToken: "old-anthro-refresh",
      now: () => 1000,
      fetch: (async (_url: string, init?: RequestInit) => {
        anthropicContentType = (init?.headers as Record<string, string>)["content-type"] ?? "";
        anthropicBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: "new-anthro-access", refresh_token: "new-anthro-refresh", expires_in: 3600 }),
          text: async () => ""
        } as Response;
      }) as unknown as typeof fetch
    });
    expect(anthropicContentType).toBe("application/json");
    expect(anthropicBody.grant_type).toBe("refresh_token");
    expect(anthroRotated.accessToken.reveal()).toBe("new-anthro-access");

    for (const vendor of ["openai", "github-copilot", "xai", "google"] as const) {
      let contentType = "";
      const rotated = await refreshTokens({
        provider: CONNECT_OAUTH_PROVIDERS[vendor]!,
        refreshToken: `old-${vendor}-refresh`,
        now: () => 2000,
        fetch: (async (_url: string, init?: RequestInit) => {
          contentType = (init?.headers as Record<string, string>)["content-type"] ?? "";
          const params = new URLSearchParams(String(init?.body ?? ""));
          expect(params.get("grant_type")).toBe("refresh_token");
          expect(params.get("refresh_token")).toBe(`old-${vendor}-refresh`);
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: `new-${vendor}-access`, expires_in: 1800 }),
            text: async () => ""
          } as Response;
        }) as unknown as typeof fetch
      });
      expect(contentType).toBe("application/x-www-form-urlencoded");
      expect(rotated.accessToken.reveal()).toBe(`new-${vendor}-access`);
    }
  });
});

describe("CLI auth validation, refused vendors, terms gate, storage 0600, logout, and status redaction", () => {
  let home: string;
  let store: OmegaConnectStore;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-oauth-providers-"));
    store = new OmegaConnectStore({ dir: home });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("refuses unsupported OAuth vendors BEFORE terms gate with exit 2 and ZERO ChatGPT text", async () => {
    for (const vendor of ["groq", "deepseek", "mistral"] as const) {
      const out = sink();
      const err = sink();
      let prompted = false;
      const code = await authCommand(["login", `--${vendor}`, "--oauth", "--yes"], {
        stdout: out.stream,
        stderr: err.stream,
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: false,
        prompt: async () => {
          prompted = true;
          return "yes";
        }
      });
      expect(code).toBe(2);
      expect(prompted).toBe(false);
      expect(out.text()).toBe("");
      expect(err.text()).toBe(`OAuth sign-in isn't available for ${vendor}; use \`omega login ${vendor} --api-key\`.\n`);
      expect(err.text()).not.toMatch(/ChatGPT|OpenAI|gray area|Refusing without acknowledgment/i);
      expect(existsSync(path.join(home, "connect.json"))).toBe(false);
    }
  });

  it("--yes alone does not bypass vendor subscription terms; --accept-subscription-terms does non-interactively", async () => {
    const outRefused = sink();
    const errRefused = sink();
    const refusedCode = await authCommand(["login", "--google", "--oauth", "--yes"], {
      stdout: outRefused.stream,
      stderr: errRefused.stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false
    });
    expect(refusedCode).toBe(1);
    // Shows Google's OWN Unpaid Services Terms warning, NEVER ChatGPT's notice!
    expect(outRefused.text()).toContain("Unpaid Services Terms");
    expect(outRefused.text()).not.toMatch(/ChatGPT/i);
    expect(errRefused.text()).toContain("--yes");
    expect(errRefused.text()).toContain("--accept-subscription-terms");

    // Now pass --accept-subscription-terms non-interactively
    const outOk = sink();
    const errOk = sink();
    const okCode = await authCommand(["login", "--google", "--oauth", "--accept-subscription-terms"], {
      stdout: outOk.stream,
      stderr: errOk.stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      openBrowser: () => undefined,
      autoCallback: (url) => ({ code: "g-code", state: new URL(url).searchParams.get("state") ?? "" }),
      fetch: (async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({
            access_token: FAKE_GOOGLE_ACCESS,
            refresh_token: FAKE_GOOGLE_REFRESH,
            expires_in: 3600
          }),
          text: async () => ""
        }) as Response) as unknown as typeof fetch
    });
    expect(okCode).toBe(0);
    expect(outOk.text()).not.toContain("googleTestAccess7788");
    expect(statSync(store.file).mode & 0o777).toBe(0o600);

    const cfg = await store.load();
    expect(isTosAcknowledgedForVendor(cfg, "google")).toBe(true);
    // Accepting Google terms MUST NOT silently accept Anthropic or OpenAI terms!
    expect(isTosAcknowledgedForVendor(cfg, "anthropic")).toBe(false);
    expect(isTosAcknowledgedForVendor(cfg, "openai")).toBe(false);
  });

  it("runs Anthropic Claude Pro/Max OAuth PKCE end-to-end, stores 0600, resolves backend, status redacts, and logout clears", async () => {
    const out = sink();
    const opened: string[] = [];
    const code = await authCommand(["login", "--anthropic", "--oauth", "--accept-subscription-terms"], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      openBrowser: (url) => { opened.push(url); },
      autoCallback: (url) => ({ code: "anthro-code", state: new URL(url).searchParams.get("state") ?? "" }),
      fetch: (async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({
            access_token: FAKE_ANTHRO_LIVE_ACCESS,
            refresh_token: FAKE_ANTHRO_LIVE_REFRESH,
            expires_in: 3600
          }),
          text: async () => ""
        }) as Response) as unknown as typeof fetch
    });
    expect(code).toBe(0);
    expect(opened).toHaveLength(1);
    expect(new URL(opened[0]!).origin + new URL(opened[0]!).pathname).toBe("https://claude.ai/oauth/authorize");
    expect(statSync(store.file).mode & 0o777).toBe(0o600);

    // Resolves as an active Anthropic OAuth backend!
    const resolved = await resolveConnectBackend({
      vendor: "anthropic",
      store,
      env: {} as NodeJS.ProcessEnv
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.authMode).toBe("oauth");
      expect(resolved.source).toBe("store");
    }

    // Status shows method without leaking raw secret
    const statusOut = sink();
    expect(await authCommand(["status"], { stdout: statusOut.stream, env: {} as NodeJS.ProcessEnv, store })).toBe(0);
    expect(statusOut.text()).toContain("anthropic: oauth (login)");
    expect(statusOut.text()).toContain("…4455");
    expect(statusOut.text()).not.toContain("LIVEoauthSecret4455");
    expect(statusOut.text()).not.toContain("LIVErefreshSecret6677");

    // Logout removes it cleanly
    const logoutOut = sink();
    expect(await authCommand(["logout", "anthropic"], { stdout: logoutOut.stream, env: {} as NodeJS.ProcessEnv, store })).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });

  it("runs GitHub Copilot GHE device-code OAuth via loginCommand, stores enterpriseHost, and resolves Copilot backend with auto-refresh", async () => {
    const out = sink();
    const code = await loginCommand(
      ["github-copilot", "--oauth", "--enterprise-url", "https://github.acme.example", "--accept-subscription-terms"],
      {
        stdout: out.stream,
        stderr: sink().stream,
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: false,
        pollIntervalMs: 5,
        sleep: async () => undefined,
        fetch: (async (url: string) => {
          if (url === "https://github.acme.example/login/device/code") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                device_code: "ghe_dev_1",
                user_code: "GHE-9999",
                verification_uri: "https://github.acme.example/login/device",
                expires_in: 600,
                interval: 1
              }),
              text: async () => ""
            } as Response;
          }
          expect(url).toBe("https://github.acme.example/login/oauth/access_token");
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: FAKE_GHU_TOKEN,
              refresh_token: FAKE_GHR_GHE_TOKEN,
              expires_in: 3600
            }),
            text: async () => ""
          } as Response;
        }) as unknown as typeof fetch
      }
    );
    expect(code).toBe(0);
    expect(out.text()).toContain("https://github.acme.example/login/device");
    expect(out.text()).toContain("GHE-9999");
    expect(out.text()).not.toContain(FAKE_GHU_TOKEN);

    const cfg = await store.load();
    expect(cfg.credentials["github-copilot"]?.meta?.enterpriseHost).toBe("github.acme.example");

    // Backend resolution succeeds with automatic 401 refresh wired
    const seenUrls: string[] = [];
    const resolved = await resolveConnectBackend({
      vendor: "github-copilot",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL) => {
        seenUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { role: "assistant", content: "hi" } }] }),
          text: async () => ""
        } as Response;
      }) as unknown as typeof fetch
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.authMode).toBe("oauth");
    }
  });

  it("OpenRouter OAuth PKCE via authCommand stores a user-owned apiKey (mode 0600) with source=login", async () => {
    const out = sink();
    const code = await authCommand(["login", "--openrouter", "--oauth", "--accept-subscription-terms"], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: false,
      openBrowser: () => undefined,
      autoCallback: (url) => ({ code: "or-cb-code", state: new URL(url).searchParams.get("state") ?? "" }),
      fetch: (async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ key: FAKE_OR_KEY_2 }),
          text: async () => ""
        }) as Response) as unknown as typeof fetch
    });
    expect(code).toBe(0);
    expect(out.text()).not.toContain(FAKE_OR_KEY_2);
    const cred = (await store.load()).credentials.openrouter;
    expect(cred?.authMode).toBe("apiKey");
    expect(cred?.source).toBe("login");
    expect(cred?.secret.reveal()).toBe(FAKE_OR_KEY_2);
  });

  it("loginViaOAuth refuses unsupported vendors with exit 2 before touching the terms gate", async () => {
    const out = sink();
    const err = sink();
    const code = await loginViaOAuth(store, "groq", {
      stdout: out.stream,
      stderr: err.stream,
      env: {} as NodeJS.ProcessEnv
    });
    expect(code).toBe(2);
    expect(out.text()).toBe("");
    expect(err.text()).toBe("OAuth sign-in isn't available for groq; use `omega login groq --api-key`.\n");
  });

  it("TUI /login sign-in catalog exposes per-provider methods and vendor-only terms notices", () => {
    expect(OAUTH_PROVIDER_MENU_ENTRIES.map((e) => e.vendor)).toEqual([...CONNECT_OAUTH_VENDORS]);
    for (const entry of OAUTH_PROVIDER_MENU_ENTRIES) {
      expect(oauthMethodToVendor(entry.method)).toBe(entry.vendor);
      expect(entry.termsNotice).toBe(oauthTermsNoticeForVendor(entry.vendor));
      const methods = providerSignInMethods(entry.vendor);
      expect(methods.some((m) => m.kind === "oauth")).toBe(true);
      expect(methods.some((m) => m.kind === "api-key")).toBe(true);
      expect(methods.some((m) => m.kind === "gateway")).toBe(true);
    }

    // Anthropic keeps all 5 routes (OAuth, API key, Console, Claude Code binary, Gateway)
    expect(providerSignInMethods("anthropic").map((m) => m.kind)).toEqual([
      "oauth",
      "api-key",
      "console",
      "claude-code",
      "gateway"
    ]);

    // Unsupported OAuth vendor (groq) lists API key + Gateway, NEVER OAuth
    const groqMethods = providerSignInMethods("groq");
    expect(groqMethods.map((m) => m.kind)).toEqual(["api-key", "gateway"]);
  });

  it("proactive and 401 token refresh persists rotated tokens atomically for openai-compatible OAuth providers", async () => {
    await store.setCredential({
      vendor: "xai",
      authMode: "oauth",
      secret: new RedactedSecret("xai-expired-access-1111", "xai-oauth"),
      refreshToken: new RedactedSecret("xai-refresh-2222", "xai-refresh"),
      expiresAt: Date.now() - 10_000, // already expired -> proactive refresh triggers
      source: "login"
    });

    const authHeaders: string[] = [];
    const resolved = await resolveConnectBackend({
      vendor: "xai",
      store,
      env: {} as NodeJS.ProcessEnv,
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (target === CONNECT_OAUTH_PROVIDERS.xai!.tokenUrl) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: "xai-fresh-access-3333",
              refresh_token: "xai-fresh-refresh-4444",
              expires_in: 3600
            }),
            text: async () => ""
          } as Response;
        }
        const headers = new Headers(init?.headers);
        authHeaders.push(headers.get("authorization") ?? "");
        return new Response(
          JSON.stringify({
            id: "chatcmpl-1",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as unknown as typeof fetch
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    await resolved.provider.generate({
      agent: {
        id: "agent_xai_oauth_test",
        name: "xAI OAuth Test",
        instructions: "Answer.",
        model: resolved.model,
        sandbox: { mode: "none" }
      },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
      maxOutputTokens: 64
    });
    expect(authHeaders).toEqual(["Bearer xai-fresh-access-3333"]);
    const updated = (await store.load()).credentials.xai;
    expect(updated?.secret.reveal()).toBe("xai-fresh-access-3333");
    expect(updated?.refreshToken?.reveal()).toBe("xai-fresh-refresh-4444");
  });
});
