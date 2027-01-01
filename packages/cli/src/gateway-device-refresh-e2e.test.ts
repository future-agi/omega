import { createServer, type Server } from "node:http";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { knownSecretValues } from "./connect/known-secret-values.js";
import {
  gatewayAuthFileMode,
  loadGatewayAuth,
  resolveGatewayAuthPath,
  resolveGatewayAuthUrl,
  saveGatewayAuth,
} from "./gateway-auth-store.js";
import {
  GatewayTokenRefreshError,
  ensureFreshGatewayAuth,
  isGatewayTokenFamilyRevokedError,
  resolveGatewayRefreshLockPath,
} from "./gateway-client.js";
import {
  gatewayCreditsCommand,
  gatewayLoginCommand,
  gatewayLogoutCommand,
  gatewayWhoamiCommand,
} from "./gateway-cli-commands.js";
import { gatewayAddress, gatewayDeviceLogin } from "./gateway-device-login.js";

function captureOut() {
  let buf = "";
  return {
    stream: {
      write(chunk: string) {
        buf += chunk;
        return true;
      },
    },
    text: () => buf,
  };
}

interface TokenRecord {
  readonly accessToken: string;
  readonly expiresAtMs: number;
  readonly familyId: string;
  readonly deviceId: string;
}

interface RefreshRecord {
  readonly refreshToken: string;
  readonly deviceId: string;
  readonly familyId: string;
  readonly generation: number;
  consumed: boolean;
}

describe("CLI device login, separate authUrl vs gatewayUrl, and 15m rotating refresh E2E", () => {
  let authServer: Server;
  let inferenceServer: Server;
  let authUrl: string;
  let inferenceUrl: string;
  let tmpHome: string;

  let deviceSeq = 0;
  let tokenSeq = 0;
  const approvedCodes = new Set<string>();
  const activeTokens = new Map<string, TokenRecord>();
  const refreshTokens = new Map<string, RefreshRecord>();
  const revokedFamilies = new Set<string>();

  const authRequests: Array<{ method: string; pathname: string; body?: Record<string, unknown> }> =
    [];
  const inferenceRequests: Array<{
    method: string;
    pathname: string;
    auth: string;
    body?: Record<string, unknown>;
  }> = [];

  const issuePair = (deviceId: string, familyId: string, generation: number) => {
    tokenSeq += 1;
    const nowMs = Date.now();
    const expiresIn = 900; // 15 minutes
    const refreshExpiresIn = 30 * 24 * 3600;
    const accessToken = `tui_jwt_gen${generation}_seq${tokenSeq}_secret_value`;
    const refreshToken = `tui_rt_gen${generation}_seq${tokenSeq}_secret_value`;
    const expiresAtMs = nowMs + expiresIn * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const refreshExpiresAt = new Date(nowMs + refreshExpiresIn * 1000).toISOString();
    activeTokens.set(accessToken, { accessToken, expiresAtMs, familyId, deviceId });
    refreshTokens.set(refreshToken, {
      refreshToken,
      deviceId,
      familyId,
      generation,
      consumed: false,
    });
    return {
      accessToken,
      refreshToken,
      expiresIn,
      expiresAt,
      refreshExpiresIn,
      refreshExpiresAt,
      deviceId,
      familyId,
      generation,
    };
  };

  const verifyBearer = (authHeader: string): TokenRecord | undefined => {
    if (!authHeader.startsWith("Bearer ")) return undefined;
    const token = authHeader.slice("Bearer ".length).trim();
    const rec = activeTokens.get(token);
    if (!rec) return undefined;
    if (revokedFamilies.has(rec.familyId)) return undefined;
    if (Date.now() >= rec.expiresAtMs) return undefined;
    return rec;
  };

  beforeAll(async () => {
    tmpHome = mkdtempSync(path.join(os.tmpdir(), "omega-cli-refresh-e2e-"));

    authServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      authRequests.push({
        method: req.method ?? "GET",
        pathname: url.pathname,
        ...(body !== undefined ? { body } : {}),
      });

      const sendJson = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };

      if (req.method === "POST" && url.pathname === "/v1/auth/device/start") {
        deviceSeq += 1;
        const deviceCode = `fidc_e2e_${deviceSeq}`;
        const userCode = `CODE-000${deviceSeq}`;
        sendJson(200, {
          deviceCode,
          userCode,
          verificationUri: `${authUrl}/device`,
          verificationUriComplete: `${authUrl}/device?user_code=${userCode}`,
          expiresIn: 600,
          interval: 1,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/device/poll") {
        const deviceCode = typeof body?.deviceCode === "string" ? body.deviceCode : "";
        if (!approvedCodes.has(deviceCode)) {
          sendJson(202, { status: "authorization_pending", interval: 1 });
          return;
        }
        const deviceId =
          typeof body?.deviceId === "string" && body.deviceId.trim().length > 0
            ? body.deviceId.trim()
            : `dev_e2e_${deviceSeq}`;
        const familyId = `fam_e2e_${deviceSeq}`;
        const pair = issuePair(deviceId, familyId, 1);
        sendJson(200, {
          status: "approved",
          ...pair,
          tokenType: "Bearer",
          user: { id: "usr_e2e_1", email: "dev@example.test", name: "Dev Builder" },
          org: { id: "org_e2e_1", name: "Acme Labs", plan: "standard" },
          scopes: ["chat", "models"],
          balanceUsd: 18.5,
          plan: "standard",
          authUrl,
          gatewayUrl: inferenceUrl,
          inferenceUrl,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/token/refresh") {
        const rt = typeof body?.refreshToken === "string" ? body.refreshToken : "";
        const devId = typeof body?.deviceId === "string" ? body.deviceId : "";
        const record = refreshTokens.get(rt);
        if (!record) {
          sendJson(401, {
            error: {
              code: "REFRESH_TOKEN_INVALID",
              type: "authentication_error",
              message: "Unknown refresh token.",
            },
            code: "REFRESH_TOKEN_INVALID",
            error_code: "refresh_token_invalid",
            message: "Unknown refresh token.",
          });
          return;
        }
        if (record.deviceId !== devId) {
          sendJson(401, {
            error: {
              code: "DEVICE_MISMATCH",
              type: "authentication_error",
              message: "Device mismatch.",
            },
            code: "DEVICE_MISMATCH",
            error_code: "device_mismatch",
            message: "Device mismatch.",
          });
          return;
        }
        if (record.consumed || revokedFamilies.has(record.familyId)) {
          revokedFamilies.add(record.familyId);
          sendJson(401, {
            error: {
              code: "REFRESH_TOKEN_REUSED",
              type: "authentication_error",
              message: `Refresh token reuse detected for ${rt}`,
            },
            code: "REFRESH_TOKEN_REUSED",
            error_code: "refresh_token_reused",
            familyId: record.familyId,
            message: `Refresh token reuse detected for ${rt}`,
          });
          return;
        }
        record.consumed = true;
        const rotated = issuePair(record.deviceId, record.familyId, record.generation + 1);
        sendJson(200, {
          ...rotated,
          tokenType: "Bearer",
          user: { id: "usr_e2e_1", email: "dev@example.test", name: "Dev Builder" },
          org: { id: "org_e2e_1", name: "Acme Labs", plan: "standard" },
          scopes: ["chat", "models"],
          authUrl,
          gatewayUrl: inferenceUrl,
          inferenceUrl,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/logout") {
        const verified = verifyBearer(req.headers.authorization ?? "");
        if (!verified) {
          sendJson(401, { error: "unauthorized" });
          return;
        }
        revokedFamilies.add(verified.familyId);
        sendJson(200, { ok: true, revoked: true });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/billing/credits") {
        const verified = verifyBearer(req.headers.authorization ?? "");
        if (!verified) {
          sendJson(401, { error: "unauthorized" });
          return;
        }
        sendJson(200, {
          orgId: "org_e2e_1",
          plan: "standard",
          currency: "USD",
          balanceUsd: 18.5,
          monthlySpendUsd: 1.25,
          topUpUrl: `${authUrl}/billing`,
          transactions: [],
          bundleStatus: {
            schemaVersion: "omega-bundle-status/v1",
            planTier: "standard_tier",
            tierName: "Standard Plan",
            promoActive: false,
            usagePct: 24,
            window5hPct: 12,
            windowWeeklyPct: 20,
            fallbackActive: false,
            zdrVerified: true,
          },
        });
        return;
      }

      sendJson(404, { error: "not_found" });
    });

    inferenceServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      const auth = req.headers.authorization ?? "";
      inferenceRequests.push({
        method: req.method ?? "GET",
        pathname: url.pathname,
        auth,
        ...(body !== undefined ? { body } : {}),
      });

      const sendJson = (
        status: number,
        value: unknown,
        extraHeaders: Record<string, string> = {},
      ) => {
        res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
        res.end(JSON.stringify(value));
      };

      // Inference gateway NEVER hosts /v1/auth/* endpoints.
      if (url.pathname.startsWith("/v1/auth/")) {
        sendJson(404, {
          error: { code: "not_found", message: "Auth routes are not hosted on inference gateway." },
        });
        return;
      }

      const verified = verifyBearer(auth);
      if (!verified) {
        sendJson(401, { error: { code: "invalid_token", message: "Token expired or revoked." } });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/models") {
        sendJson(200, {
          object: "list",
          data: [
            {
              id: "acme/open-model",
              provider: "acme",
              displayName: "Acme Open Model",
              tierBadge: "included",
              tierBadgeLabel: "Included",
              zdrVerified: true,
            },
          ],
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/key") {
        sendJson(200, {
          object: "api_key",
          data: {
            id: verified.deviceId,
            key_prefix: "tui_jwt",
            name: "Dev Builder",
            owner: "dev@example.test",
            status: "active",
            key_type: "tui_jwt",
            is_managed: true,
            org_id: "org_e2e_1",
            org_name: "Acme Labs",
            plan: "standard",
            credits: { balance_usd: 18.5 },
            monthly_spend_usd: 1.25,
            bundleStatus: {
              schemaVersion: "omega-bundle-status/v1",
              planTier: "standard_tier",
              tierName: "Standard Plan",
              promoActive: false,
              usagePct: 24,
              window5hPct: 12,
              windowWeeklyPct: 20,
              fallbackActive: false,
              zdrVerified: true,
            },
          },
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const tools = Array.isArray(body?.tools) ? body.tools : [];
        if (tools.length > 0) {
          sendJson(
            200,
            {
              id: "chatcmpl_tools_1",
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model: String(body?.model ?? "acme/open-model"),
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_lookup_1",
                        type: "function",
                        function: {
                          name: "lookup_status",
                          arguments: JSON.stringify({ service: "gateway" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 48, completion_tokens: 16, total_tokens: 64 },
            },
            { "x-agentcc-cost": "0.000500" },
          );
          return;
        }
        sendJson(
          200,
          {
            id: "chatcmpl_plain_1",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: String(body?.model ?? "acme/open-model"),
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Initial turn OK" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
          },
          { "x-agentcc-cost": "0.000100" },
        );
        return;
      }

      sendJson(404, { error: "not_found" });
    });

    await new Promise<void>((resolve) => authServer.listen(0, "127.0.0.1", () => resolve()));
    await new Promise<void>((resolve) => inferenceServer.listen(0, "127.0.0.1", () => resolve()));
    const authAddr = authServer.address();
    const infAddr = inferenceServer.address();
    if (!authAddr || typeof authAddr === "string" || !infAddr || typeof infAddr === "string") {
      throw new Error("Expected TCP addresses");
    }
    authUrl = `http://127.0.0.1:${authAddr.port}`;
    inferenceUrl = `http://127.0.0.1:${infAddr.port}`;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => authServer.close(() => resolve()));
    await new Promise<void>((resolve) => inferenceServer.close(() => resolve()));
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("runs login -> persist refreshToken/deviceId/authUrl/gatewayUrl -> advance >15m -> auto refresh -> OpenAI tools/tool_calls -> second login cleanly against authUrl", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2030-06-15T12:00:00.000Z");
    vi.setSystemTime(t0);

    const env: NodeJS.ProcessEnv = {
      OMEGA_HOME: path.join(tmpHome, "e2e-main"),
      OMEGA_OPENAI_API_MODE: "chat",
    };

    // 1. Initial `omega login --device` against authUrl (returning separate inferenceUrl as gatewayUrl).
    const loginOut = captureOut();
    const loginErr = captureOut();
    const exit1 = await gatewayLoginCommand(
      ["--device", "--gateway-url", authUrl, "--no-open", "--poll-interval-ms", "15"],
      {
        stdout: loginOut.stream,
        stderr: loginErr.stream,
        env,
        onDeviceCode: ({ deviceCode }) => {
          setTimeout(() => {
            approvedCodes.add(deviceCode);
          }, 20);
        },
      },
    );
    expect(exit1).toBe(0);
    expect(gatewayAuthFileMode(env)).toBe(0o600);

    const stored1 = loadGatewayAuth(env);
    expect(stored1).toBeDefined();
    expect(stored1?.authMode).toBe("device");
    expect(stored1?.authUrl).toBe(authUrl);
    expect(stored1?.gatewayUrl).toBe(inferenceUrl);
    expect(stored1?.authUrl).not.toBe(stored1?.gatewayUrl);
    expect(stored1?.accessToken).toMatch(/^tui_jwt_gen1_/);
    expect(stored1?.refreshToken).toMatch(/^tui_rt_gen1_/);
    expect(stored1?.deviceId).toBe("dev_e2e_1");
    expect(stored1?.expiresAt).toBe(new Date(t0 + 900_000).toISOString());

    // Zero secret leakage in stdout/stderr, and both accessToken + refreshToken registered for masking.
    expect(loginOut.text()).not.toContain(stored1!.accessToken);
    expect(loginOut.text()).not.toContain(stored1!.refreshToken!);
    expect(loginErr.text()).not.toContain(stored1!.accessToken);
    expect(loginErr.text()).not.toContain(stored1!.refreshToken!);
    const knownSecrets = await knownSecretValues(env);
    expect(knownSecrets).toContain(stored1!.accessToken);
    expect(knownSecrets).toContain(stored1!.refreshToken!);

    // 2. Resolve real CLI chat provider and send an initial turn before expiry (no refresh yet).
    const resolved = await resolveChatBackend({ stdout: captureOut().stream, env }, [
      "--model",
      "acme/open-model",
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    vi.setSystemTime(t0 + 60_000); // +1 minute (fresh)
    const firstReply = await resolved.provider.generate({
      agent: { id: "a", name: "a", instructions: "be helpful", model: "acme/open-model" },
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      modalities: ["text"],
    });
    expect(firstReply.content).toContain("Initial turn OK");
    expect(authRequests.filter((r) => r.pathname === "/v1/auth/token/refresh")).toHaveLength(0);

    // 3. Advance clock past 15 minutes -> automatic POST <authUrl>/v1/auth/token/refresh -> OpenAI tools + tool_calls!
    const t1 = t0 + 16 * 60_000;
    vi.setSystemTime(t1);
    const toolReply = await resolved.provider.generate({
      agent: { id: "a", name: "a", instructions: "use tools", model: "acme/open-model" },
      messages: [{ role: "user", content: "check gateway status" }],
      tools: [
        {
          name: "lookup_status",
          description: "Inspect service health",
          inputSchema: {
            type: "object",
            properties: { service: { type: "string" } },
            required: ["service"],
          },
        },
      ],
      modalities: ["text"],
    });

    // Verify automatic refresh fired against authUrl with exact { refreshToken, deviceId }.
    const refreshCalls1 = authRequests.filter((r) => r.pathname === "/v1/auth/token/refresh");
    expect(refreshCalls1).toHaveLength(1);
    expect(refreshCalls1[0]?.body).toEqual({
      refreshToken: stored1!.refreshToken,
      deviceId: stored1!.deviceId,
    });

    // Verify rotated token atomically saved back to StoredGatewayAuth while preserving separate authUrl & gatewayUrl.
    const stored2 = loadGatewayAuth(env);
    expect(stored2?.accessToken).toMatch(/^tui_jwt_gen2_/);
    expect(stored2?.refreshToken).toMatch(/^tui_rt_gen2_/);
    expect(stored2?.deviceId).toBe(stored1!.deviceId);
    expect(stored2?.authUrl).toBe(authUrl);
    expect(stored2?.gatewayUrl).toBe(inferenceUrl);
    expect(stored2?.expiresAt).toBe(new Date(t1 + 900_000).toISOString());
    expect(gatewayAuthFileMode(env)).toBe(0o600);
    // Consumed single-use refresh token is no longer on disk.
    expect(readFileSync(resolveGatewayAuthPath(env), "utf8")).not.toContain(stored1!.refreshToken!);

    // Verify inference call carried rotated Bearer JWT + OpenAI `tools` and parsed `tool_calls`.
    const chatCalls = inferenceRequests.filter((r) => r.pathname === "/v1/chat/completions");
    const lastChatCall = chatCalls.at(-1);
    expect(lastChatCall?.auth).toBe(`Bearer ${stored2!.accessToken}`);
    expect(Array.isArray(lastChatCall?.body?.tools)).toBe(true);
    expect(
      (lastChatCall?.body?.tools as Array<{ function?: { name?: string } }>)[0]?.function?.name,
    ).toBe("lookup_status");
    expect(toolReply.toolCalls).toHaveLength(1);
    expect(toolReply.toolCalls?.[0]).toMatchObject({
      id: "call_lookup_1",
      name: "lookup_status",
      arguments: { service: "gateway" },
    });

    // 4. Advance clock past another 15 minutes -> `omega whoami` & `omega credits` auto-refresh too!
    const t2 = t1 + 16 * 60_000;
    vi.setSystemTime(t2);
    const whoOut = captureOut();
    expect(await gatewayWhoamiCommand(["--json"], { stdout: whoOut.stream, env })).toBe(0);
    const stored3 = loadGatewayAuth(env);
    expect(stored3?.accessToken).toMatch(/^tui_jwt_gen3_/);
    expect(stored3?.refreshToken).toMatch(/^tui_rt_gen3_/);
    expect(whoOut.text()).not.toContain(stored3!.accessToken);
    expect(whoOut.text()).not.toContain(stored3!.refreshToken!);
    const whoJson = JSON.parse(whoOut.text()) as {
      authenticated: boolean;
      authUrl?: string;
      gatewayUrl: string;
      bundleStatus?: { tierName?: string };
    };
    expect(whoJson.authenticated).toBe(true);
    expect(whoJson.authUrl).toBe(authUrl);
    expect(whoJson.gatewayUrl).toBe(inferenceUrl);
    expect(whoJson.bundleStatus?.tierName).toBe("Standard Plan");

    const credOut = captureOut();
    expect(await gatewayCreditsCommand(["--json"], { stdout: credOut.stream, env })).toBe(0);
    const credJson = JSON.parse(credOut.text()) as {
      balanceUsd: number;
      bundleStatus?: { tierName?: string };
    };
    expect(credJson.balanceUsd).toBe(18.5);
    expect(credJson.bundleStatus?.tierName).toBe("Standard Plan");

    // 5. Run `omega login --device` a SECOND time cleanly WITHOUT `--gateway-url` (even if AGENTCC_GATEWAY_URL is set!).
    const envWithInferenceVar: NodeJS.ProcessEnv = {
      ...env,
      AGENTCC_GATEWAY_URL: inferenceUrl,
    };
    expect(gatewayAddress(envWithInferenceVar)).toBe(authUrl);
    const loginOut2 = captureOut();
    const loginErr2 = captureOut();
    const exit2 = await gatewayLoginCommand(["--device", "--no-open", "--poll-interval-ms", "15"], {
      stdout: loginOut2.stream,
      stderr: loginErr2.stream,
      env: envWithInferenceVar,
      onDeviceCode: ({ deviceCode }) => {
        setTimeout(() => {
          approvedCodes.add(deviceCode);
        }, 20);
      },
    });
    expect(exit2).toBe(0);
    const stored4 = loadGatewayAuth(envWithInferenceVar);
    expect(stored4?.authUrl).toBe(authUrl);
    expect(stored4?.gatewayUrl).toBe(inferenceUrl);
    expect(stored4?.deviceId).toBe(stored1!.deviceId); // Reused stable deviceId on re-login.
    expect(stored4?.accessToken).not.toBe(stored3!.accessToken);

    // Inference gateway must NEVER receive any `/v1/auth/*` requests (device start, poll, refresh, or logout).
    expect(inferenceRequests.filter((r) => r.pathname.startsWith("/v1/auth/"))).toEqual([]);

    // 6. Logout revokes on `authUrl` (not `inferenceUrl`) and clears local auth.json.
    const logoutOut = captureOut();
    expect(
      await gatewayLogoutCommand(["--json"], {
        stdout: logoutOut.stream,
        env: envWithInferenceVar,
      }),
    ).toBe(0);
    expect(JSON.parse(logoutOut.text())).toMatchObject({
      ok: true,
      loggedOut: true,
      revokedRemote: true,
    });
    expect(loadGatewayAuth(envWithInferenceVar)).toBeUndefined();
    expect(authRequests.some((r) => r.pathname === "/v1/auth/logout")).toBe(true);
    expect(inferenceRequests.filter((r) => r.pathname.startsWith("/v1/auth/"))).toEqual([]);
  });

  it("deduplicates concurrent refreshes, adopts disk rotations, purges on REFRESH_TOKEN_REUSED, and stays backwards-compatible with legacy auth.json", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2030-06-15T14:00:00.000Z");
    vi.setSystemTime(t0);

    // A. Backwards compatibility: legacy auth.json with only gatewayUrl (no authUrl, no refreshToken).
    const legacyEnv: NodeJS.ProcessEnv = { OMEGA_HOME: path.join(tmpHome, "legacy-auth") };
    saveGatewayAuth(
      {
        gatewayUrl: inferenceUrl,
        authMode: "device",
        accessToken: "legacy_static_token_1234",
        user: { id: "u_leg", email: "legacy@example.test", name: "Legacy User" },
        org: { id: "o_leg", name: "Legacy Org", plan: "standard" },
      },
      legacyEnv,
    );
    const legacy = loadGatewayAuth(legacyEnv)!;
    expect(legacy.authUrl).toBeUndefined();
    expect(resolveGatewayAuthUrl(legacy)).toBe(inferenceUrl);
    expect(gatewayAddress(legacyEnv)).toBe(inferenceUrl);
    expect(await ensureFreshGatewayAuth(legacy, { env: legacyEnv })).toEqual(legacy);

    // B. Device poll returning `inferenceUrl` (without `gatewayUrl`) persists separate `authUrl` and `gatewayUrl`.
    const infOnlyEnv: NodeJS.ProcessEnv = { OMEGA_HOME: path.join(tmpHome, "inference-url-only") };
    const infOnlyDone = await gatewayDeviceLogin({
      gatewayUrl: authUrl,
      authUrl,
      env: infOnlyEnv,
      onStarted: () => undefined,
      sleep: async () => undefined,
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).endsWith("/v1/auth/device/start")) {
          return new Response(
            JSON.stringify({
              deviceCode: "dc_inf_only",
              userCode: "INF-0001",
              verificationUri: `${authUrl}/device`,
              expiresIn: 120,
              interval: 1,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (String(url).endsWith("/v1/auth/device/poll")) {
          return new Response(
            JSON.stringify({
              status: "approved",
              accessToken: "jwt_inf_only_1",
              refreshToken: "rt_inf_only_1",
              deviceId: "dev_inf_only",
              tokenType: "Bearer",
              expiresIn: 900,
              authUrl,
              inferenceUrl,
              user: { id: "u_i", email: "inf@example.test", name: "Inf User" },
              org: { id: "o_i", name: "Inf Org", plan: "standard" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    expect(infOnlyDone.kind).toBe("signed-in");
    const infStored = loadGatewayAuth(infOnlyEnv)!;
    expect(infStored.authUrl).toBe(authUrl);
    expect(infStored.gatewayUrl).toBe(inferenceUrl);
    expect(infStored.refreshToken).toBe("rt_inf_only_1");
    expect(infStored.deviceId).toBe("dev_inf_only");
    expect(infStored.expiresAt).toBe(new Date(t0 + 900_000).toISOString());

    // C. Concurrent refreshes share ONE in-flight POST /v1/auth/token/refresh, then replaying consumed token purges disk!
    const concEnv: NodeJS.ProcessEnv = { OMEGA_HOME: path.join(tmpHome, "concurrent-refresh") };
    const initialPair = issuePair("dev_conc_1", "fam_conc_1", 1);
    saveGatewayAuth(
      {
        authUrl,
        gatewayUrl: inferenceUrl,
        authMode: "device",
        accessToken: initialPair.accessToken,
        refreshToken: initialPair.refreshToken,
        deviceId: initialPair.deviceId,
        familyId: initialPair.familyId,
        expiresAt: initialPair.expiresAt,
        user: { id: "usr_e2e_1", email: "dev@example.test", name: "Dev Builder" },
        org: { id: "org_e2e_1", name: "Acme Labs", plan: "standard" },
      },
      concEnv,
    );
    const staleBefore = loadGatewayAuth(concEnv)!;
    const beforeRefreshCount = authRequests.filter(
      (r) => r.pathname === "/v1/auth/token/refresh",
    ).length;

    // Advance into the 60s pre-expiry skew window (at 14m30s -> 30s remaining <= 60s).
    vi.setSystemTime(t0 + 870_000);
    const [rA, rB] = await Promise.all([
      ensureFreshGatewayAuth(staleBefore, { env: concEnv }),
      ensureFreshGatewayAuth(staleBefore, { env: concEnv }),
    ]);
    const afterRefreshCount = authRequests.filter(
      (r) => r.pathname === "/v1/auth/token/refresh",
    ).length;
    expect(afterRefreshCount - beforeRefreshCount).toBe(1);
    expect(rA.accessToken).toBe(rB.accessToken);
    expect(rA.refreshToken).toBe(rB.refreshToken);
    expect(rA.accessToken).toMatch(/^tui_jwt_gen2_/);

    // Calling ensureFreshGatewayAuth again with the stale in-memory copy adopts the fresh on-disk token (0 extra refreshes).
    const adopted = await ensureFreshGatewayAuth(staleBefore, { env: concEnv });
    expect(adopted.accessToken).toBe(rA.accessToken);
    expect(authRequests.filter((r) => r.pathname === "/v1/auth/token/refresh").length).toBe(
      afterRefreshCount,
    );

    // Simulating a stolen/replayed consumed refresh token triggers REFRESH_TOKEN_REUSED -> immediate local purge & redacted error!
    const authFile = resolveGatewayAuthPath(concEnv);
    writeFileSync(
      authFile,
      `${JSON.stringify({ ...staleBefore, expiresAt: new Date(t0).toISOString() }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    chmodSync(authFile, 0o600);
    const replayed = loadGatewayAuth(concEnv)!;
    let err: unknown;
    try {
      await ensureFreshGatewayAuth(replayed, { env: concEnv });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(GatewayTokenRefreshError);
    expect(isGatewayTokenFamilyRevokedError(err)).toBe(true);
    expect((err as Error).message).not.toContain(initialPair.refreshToken);
    expect((err as Error).message).toContain("[REDACTED]");
    expect(loadGatewayAuth(concEnv)).toBeUndefined();
  });

  it("serializes parallel CLI processes via <authFile>.refresh.lock, adopts sibling rotations, and reclaims stale locks", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2030-06-15T16:00:00.000Z");
    vi.setSystemTime(t0);

    // 1. Real parallel lockfile contention: two symlinked OMEGA_HOME paths point to the exact same directory
    //    so in-process flight keys differ and ONLY `<authFile>.refresh.lock` serializes the two callers!
    const realDir = path.join(tmpHome, "lock-race-real");
    const aliasDir = path.join(tmpHome, "lock-race-alias");
    const envProcA: NodeJS.ProcessEnv = { OMEGA_HOME: realDir };
    const envProcB: NodeJS.ProcessEnv = { OMEGA_HOME: aliasDir };

    const racePair = issuePair("dev_lock_race_1", "fam_lock_race_1", 1);
    saveGatewayAuth(
      {
        authUrl,
        gatewayUrl: inferenceUrl,
        authMode: "device",
        accessToken: racePair.accessToken,
        refreshToken: racePair.refreshToken,
        deviceId: racePair.deviceId,
        familyId: racePair.familyId,
        expiresAt: racePair.expiresAt,
        user: { id: "usr_e2e_1", email: "dev@example.test", name: "Dev Builder" },
        org: { id: "org_e2e_1", name: "Acme Labs", plan: "standard" },
      },
      envProcA,
    );
    symlinkSync(realDir, aliasDir, "dir");

    const staleA = loadGatewayAuth(envProcA)!;
    const staleB = loadGatewayAuth(envProcB)!;
    const beforeRaceRefreshCount = authRequests.filter(
      (r) => r.pathname === "/v1/auth/token/refresh",
    ).length;

    // Advance past 15m so both callers attempt to rotate simultaneously.
    vi.setSystemTime(t0 + 16 * 60_000);
    const [resA, resB] = await Promise.all([
      ensureFreshGatewayAuth(staleA, { env: envProcA }),
      ensureFreshGatewayAuth(staleB, { env: envProcB }),
    ]);
    const afterRaceRefreshCount = authRequests.filter(
      (r) => r.pathname === "/v1/auth/token/refresh",
    ).length;
    expect(afterRaceRefreshCount - beforeRaceRefreshCount).toBe(1);
    expect(resA.accessToken).toMatch(/^tui_jwt_gen2_/);
    expect(resB.accessToken).toBe(resA.accessToken);
    expect(resB.refreshToken).toBe(resA.refreshToken);
    expect(existsSync(resolveGatewayRefreshLockPath(envProcA))).toBe(false);

    // 2. Active sibling lock held while sibling rotates disk -> waiter adopts rotated token with 0 server refresh calls.
    const siblingDir = path.join(tmpHome, "lock-sibling-wait");
    const siblingEnv: NodeJS.ProcessEnv = { OMEGA_HOME: siblingDir };
    const sibPair1 = issuePair("dev_sib_1", "fam_sib_1", 1);
    const tSib = t0 + 32 * 60_000;
    vi.setSystemTime(tSib);
    saveGatewayAuth(
      {
        authUrl,
        gatewayUrl: inferenceUrl,
        authMode: "device",
        accessToken: sibPair1.accessToken,
        refreshToken: sibPair1.refreshToken,
        deviceId: sibPair1.deviceId,
        familyId: sibPair1.familyId,
        expiresAt: new Date(tSib - 10_000).toISOString(),
        user: { id: "usr_e2e_1", email: "dev@example.test", name: "Dev Builder" },
        org: { id: "org_e2e_1", name: "Acme Labs", plan: "standard" },
      },
      siblingEnv,
    );
    const sibStale = loadGatewayAuth(siblingEnv)!;
    const siblingLockPath = resolveGatewayRefreshLockPath(siblingEnv);
    writeFileSync(
      siblingLockPath,
      `${JSON.stringify({ pid: 999_999, owner: "sibling-proc", createdAtMs: tSib })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    const beforeSibRefreshCount = authRequests.filter(
      (r) => r.pathname === "/v1/auth/token/refresh",
    ).length;
    const sibPair2 = issuePair("dev_sib_1", "fam_sib_1", 2);
    setTimeout(() => {
      saveGatewayAuth(
        {
          ...sibStale,
          accessToken: sibPair2.accessToken,
          refreshToken: sibPair2.refreshToken,
          expiresAt: new Date(tSib + 900_000).toISOString(),
        },
        siblingEnv,
      );
      unlinkSync(siblingLockPath);
    }, 60);

    const adoptedFromSibling = await ensureFreshGatewayAuth(sibStale, { env: siblingEnv });
    expect(adoptedFromSibling.accessToken).toBe(sibPair2.accessToken);
    expect(adoptedFromSibling.refreshToken).toBe(sibPair2.refreshToken);
    expect(authRequests.filter((r) => r.pathname === "/v1/auth/token/refresh").length).toBe(
      beforeSibRefreshCount,
    );
    expect(existsSync(siblingLockPath)).toBe(false);

    // 3. Stale lock (>30s old) is automatically reclaimed so a crashed sibling never blocks future refreshes.
    const staleLockDir = path.join(tmpHome, "lock-stale-reclaim");
    const staleLockEnv: NodeJS.ProcessEnv = { OMEGA_HOME: staleLockDir };
    const stalePair = issuePair("dev_stale_lock_1", "fam_stale_lock_1", 1);
    saveGatewayAuth(
      {
        authUrl,
        gatewayUrl: inferenceUrl,
        authMode: "device",
        accessToken: stalePair.accessToken,
        refreshToken: stalePair.refreshToken,
        deviceId: stalePair.deviceId,
        familyId: stalePair.familyId,
        expiresAt: new Date(tSib - 10_000).toISOString(),
        user: { id: "usr_e2e_1", email: "dev@example.test", name: "Dev Builder" },
        org: { id: "org_e2e_1", name: "Acme Labs", plan: "standard" },
      },
      staleLockEnv,
    );
    const staleLockPath = resolveGatewayRefreshLockPath(staleLockEnv);
    writeFileSync(
      staleLockPath,
      `${JSON.stringify({ pid: 888_888, owner: "crashed-proc", createdAtMs: tSib - 45_000 })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    const beforeStaleRefreshCount = authRequests.filter(
      (r) => r.pathname === "/v1/auth/token/refresh",
    ).length;
    const reclaimed = await ensureFreshGatewayAuth(loadGatewayAuth(staleLockEnv)!, {
      env: staleLockEnv,
    });
    expect(authRequests.filter((r) => r.pathname === "/v1/auth/token/refresh").length).toBe(
      beforeStaleRefreshCount + 1,
    );
    expect(reclaimed.accessToken).toMatch(/^tui_jwt_gen2_/);
    expect(existsSync(staleLockPath)).toBe(false);
  });
});
