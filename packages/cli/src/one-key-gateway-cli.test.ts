import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBackendProvider } from "./backend-provider.js";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { chatProviderCredentialCheck, chatProviderSmokeCredentialCheck } from "./chat/provider-catalog.js";
import { formatFastAuthStatus, inspectFastAuthStatus } from "./startup-fast-path.js";
import { authCommand } from "./auth-command.js";

describe("CLI one-key gateway routing (AGENTCC_API_KEY)", () => {
  let server: Server;
  let gatewayOrigin: string;
  let gatewayBaseUrl: string;
  let tmpHome: string;
  const gatewayKey = ["sk", "agentcc", "cli", "onekey", "fixture", "12345678"].join("-");
  const seenModels: string[] = [];

  beforeAll(async () => {
    tmpHome = mkdtempSync(path.join(os.tmpdir(), "omega-cli-onekey-"));
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers.authorization ?? "";
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (auth !== `Bearer ${gatewayKey}`) {
        return send(401, { error: { code: "invalid_api_key", message: "Invalid API key" } });
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        return send(200, {
          object: "list",
          data: [
            { id: "openai/gpt-4o-mini", object: "model" },
            { id: "anthropic/claude-sonnet-4-6", object: "model" }
          ]
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const parsed = raw ? (JSON.parse(raw) as { model?: string; messages?: Array<{ content?: string }> }) : {};
        const model = String(parsed.model ?? "");
        seenModels.push(model);
        const lastUser = parsed.messages?.[parsed.messages.length - 1]?.content ?? "";
        const reply = String(lastUser).includes("ONEKEY-CLI-OK")
          ? "ONEKEY-CLI-OK"
          : String(lastUser).includes("ONEKEY-CHAT-OK")
            ? "ONEKEY-CHAT-OK"
            : `OK:${model}`;
        return send(200, {
          id: "chatcmpl_onekey_1",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
        });
      }
      return send(404, { error: { code: "not_found", message: `Unknown endpoint: ${url.pathname}.` } });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    gatewayOrigin = `http://127.0.0.1:${addr.port}`;
    gatewayBaseUrl = `${gatewayOrigin}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("routes omega run --backend openai --model gpt-4o-mini via AGENTCC_API_KEY + AGENTCC_BASE_URL", async () => {
    const env: NodeJS.ProcessEnv = {
      OMEGA_HOME: tmpHome,
      AGENTCC_API_KEY: gatewayKey,
      AGENTCC_BASE_URL: gatewayBaseUrl
    };
    const resolved = await resolveBackendProvider(["--backend", "openai", "--model", "gpt-4o-mini"], env);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const response = await resolved.provider.generate({
      agent: { id: "a", name: "a", instructions: "reply", model: resolved.provider.id },
      messages: [{ role: "user", content: "Reply with exactly: ONEKEY-CLI-OK" }],
      tools: [],
      modalities: ["text"]
    });
    expect(response.content).toBe("ONEKEY-CLI-OK");
    expect(seenModels).toContain("openai/gpt-4o-mini");
  });

  it("routes omega chat --backend openai --model gpt-4o-mini via AGENTCC_API_KEY", async () => {
    const env: NodeJS.ProcessEnv = {
      OMEGA_HOME: tmpHome,
      AGENTCC_API_KEY: gatewayKey,
      AGENTCC_BASE_URL: gatewayBaseUrl
    };
    const resolved = await resolveChatBackend({ env }, ["--backend", "openai", "--model", "gpt-4o-mini"]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const response = await resolved.provider.generate({
      agent: { id: "a", name: "a", instructions: "reply", model: resolved.provider.id },
      messages: [{ role: "user", content: "Reply with exactly: ONEKEY-CHAT-OK" }],
      tools: [],
      modalities: ["text"]
    });
    expect(response.content).toBe("ONEKEY-CHAT-OK");
  });

  it("routes omega chat --backend futureagi --model openai/gpt-4o-mini using AGENTCC_API_KEY + OMEGA_GATEWAY_URL", async () => {
    const env: NodeJS.ProcessEnv = {
      OMEGA_HOME: tmpHome,
      AGENTCC_API_KEY: gatewayKey,
      OMEGA_GATEWAY_URL: gatewayOrigin
    };
    const resolved = await resolveChatBackend({ env }, ["--backend", "futureagi", "--model", "openai/gpt-4o-mini"]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.provider.route?.providerId).toBe("gateway");

    const response = await resolved.provider.generate({
      agent: { id: "a", name: "a", instructions: "reply", model: "openai/gpt-4o-mini" },
      messages: [{ role: "user", content: "ping" }],
      tools: [],
      modalities: ["text"]
    });
    expect(response.content).toBe("OK:openai/gpt-4o-mini");
  });

  it("passes credential checks and reports gateway route in omega auth status without leaking the key", async () => {
    const env: NodeJS.ProcessEnv = {
      OMEGA_HOME: tmpHome,
      AGENTCC_API_KEY: gatewayKey,
      AGENTCC_BASE_URL: gatewayBaseUrl
    };
    const cred = chatProviderCredentialCheck("openai", env);
    expect(cred.ok).toBe(true);
    expect(cred.detail).toContain("AGENTCC_API_KEY");
    expect(cred.detail).not.toContain(gatewayKey);

    const smoke = chatProviderSmokeCredentialCheck("openai", env, []);
    expect(smoke.ok).toBe(true);

    const fast = inspectFastAuthStatus(env);
    expect(fast.oneKeyGateway).toEqual({
      configured: true,
      envVar: "AGENTCC_API_KEY",
      baseUrl: gatewayBaseUrl
    });
    const fastText = formatFastAuthStatus(fast);
    expect(fastText).toContain("AGENTCC_API_KEY");
    expect(fastText).toContain("one-key routing active");
    expect(fastText).not.toContain(gatewayKey);

    let authOut = "";
    const exit = await authCommand(["status"], {
      stdout: { write(chunk) { authOut += chunk; return true; } },
      env
    });
    expect(exit).toBe(0);
    expect(authOut).toContain("AGENTCC_API_KEY");
    expect(authOut).toContain(gatewayBaseUrl);
    expect(authOut).not.toContain(gatewayKey);
  });
});
