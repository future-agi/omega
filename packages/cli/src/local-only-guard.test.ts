import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveBackendProvider } from "./backend-provider.js";
import { chatCommand } from "./chat-command.js";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { remoteChatRouteBlockReason } from "./chat/durable-turn.js";
import { rebindLineProvider } from "./chat/line-model-target.js";
import { saveGatewayAuth } from "./gateway-auth-store.js";
import { LOCAL_ONLY_REFUSAL } from "./local-only.js";
import { OMEGA_LOCAL_ONLY_REFUSAL, localOnlyRemoteRefusal } from "./local-only-guard.js";

describe("local-only remote guard", () => {
  it("blocks remote providers and allows local providers or loopback endpoints", () => {
    expect(localOnlyRemoteRefusal({ env: { OMEGA_LOCAL_ONLY: "1" }, provider: "openai" })).toBe(
      LOCAL_ONLY_REFUSAL,
    );
    expect(
      localOnlyRemoteRefusal({ env: { OMEGA_LOCAL_ONLY: "1" }, provider: "echo" }),
    ).toBeUndefined();
    expect(
      localOnlyRemoteRefusal({ env: { OMEGA_LOCAL_ONLY: "1" }, provider: "ollama" }),
    ).toBeUndefined();
    expect(
      localOnlyRemoteRefusal({
        env: { OMEGA_LOCAL_ONLY: "1", OLLAMA_HOST: "https://remote.example" },
        provider: "ollama",
      }),
    ).toBe(LOCAL_ONLY_REFUSAL);
    expect(
      localOnlyRemoteRefusal({
        env: { OMEGA_LOCAL_ONLY: "1" },
        baseUrl: "http://127.0.0.1:8080/v1",
      }),
    ).toBeUndefined();
    expect(localOnlyRemoteRefusal({ env: {}, provider: "openai" })).toBeUndefined();
    // One policy for every command: any value but 0, false, no and off turns it on, and a server of the private network is the person's own.
    expect(
      localOnlyRemoteRefusal({ env: { OMEGA_LOCAL_ONLY: "enabled" }, provider: "openai" }),
    ).toBe(LOCAL_ONLY_REFUSAL);
    expect(
      localOnlyRemoteRefusal({
        env: { OMEGA_LOCAL_ONLY: "1" },
        baseUrl: "http://192.168.1.20:8080/v1",
      }),
    ).toBeUndefined();
    expect(
      localOnlyRemoteRefusal({
        env: { OMEGA_LOCAL_ONLY: "1", OLLAMA_HOST: "localhost:11434" },
        provider: "ollama",
      }),
    ).toBeUndefined();
    expect(
      localOnlyRemoteRefusal({
        env: { OMEGA_LOCAL_ONLY: "1", OLLAMA_HOST: "" },
        provider: "ollama",
      }),
    ).toBe(LOCAL_ONLY_REFUSAL);
    expect(
      localOnlyRemoteRefusal({ env: { OMEGA_LOCAL_ONLY: "1" }, provider: "constructor" }),
    ).toBe(LOCAL_ONLY_REFUSAL);
  });

  it("refuses a remote --backend beside a loopback --base-url, which no command here would send to", async () => {
    const env = { OMEGA_LOCAL_ONLY: "1", OPENAI_API_KEY: "sk-made-up-0000" };
    const named = ["--backend", "openai", "--model", "gpt-6-luna"];
    for (const args of [named, [...named, "--base-url", "http://127.0.0.1:9/v1"]]) {
      const resolved = await resolveBackendProvider(args, env);
      expect(resolved.ok ? "a remote provider" : resolved.message).toBe(LOCAL_ONLY_REFUSAL);
    }
  });
});

describe("OMEGA_LOCAL_ONLY=1 chat refusal and loopback allowance", () => {
  const capture = () => {
    const chunks: string[] = [];
    return {
      stdout: {
        write: (s: string) => {
          chunks.push(s);
          return true;
        },
      },
      text: () => chunks.join(""),
    };
  };

  it("refuses explicit remote chat backends and canonical remote models with zero network requests", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-local-only-chat-"));
    try {
      const fetchSpy = vi.fn<typeof fetch>(async () => {
        throw new Error("unexpected outbound network request under OMEGA_LOCAL_ONLY=1");
      });
      const baseEnv = {
        HOME: home,
        OMEGA_HOME: home,
        OMEGA_LOCAL_ONLY: "1",
        OPENAI_API_KEY: "sk-test",
        ANTHROPIC_API_KEY: "sk-ant-test",
        GEMINI_API_KEY: "gk-test",
        OMEGA_MODEL_API_KEY: "gw-test",
      } as NodeJS.ProcessEnv;

      const cases: ReadonlyArray<{
        readonly args: readonly string[];
        readonly extraEnv?: NodeJS.ProcessEnv;
      }> = [
        { args: ["--backend", "openai"] },
        { args: ["--backend", "anthropic"] },
        { args: ["--backend", "google"] },
        { args: ["--backend", "vertex"] },
        { args: ["--backend", "bedrock"] },
        { args: ["--backend", "claude-code"] },
        {
          args: ["--backend", "gateway"],
          extraEnv: { OMEGA_MODEL_BASE_URL: "https://remote.example/v1" },
        },
        { args: ["--model", "openai/gpt-4o-mini"] },
        { args: ["--model", "anthropic/claude-sonnet-4-5"] },
        { args: ["--model", "google/gemini-2.5-flash"] },
        { args: ["--model", "auto"] },
      ];

      for (const c of cases) {
        const resolved = await resolveChatBackend(
          { env: { ...baseEnv, ...c.extraEnv }, fetch: fetchSpy },
          c.args,
        );
        expect(resolved, c.args.join(" ")).toEqual({
          ok: false,
          message: OMEGA_LOCAL_ONLY_REFUSAL,
        });
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses stored remote gateway auth under OMEGA_LOCAL_ONLY=1 before any gateway fetch", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-local-only-gw-"));
    try {
      const fetchSpy = vi.fn<typeof fetch>(async () => {
        throw new Error("unexpected gateway fetch");
      });
      const env = { HOME: home, OMEGA_HOME: home, OMEGA_LOCAL_ONLY: "1" } as NodeJS.ProcessEnv;
      saveGatewayAuth(
        {
          gatewayUrl: "https://gateway.example.test",
          authMode: "api_key",
          accessToken: "gw-token",
          user: { id: "u1", email: "user@example.com", name: "User" },
          org: { id: "o1", name: "Org", plan: "developer" },
        },
        env,
      );
      expect(await resolveChatBackend({ env, fetch: fetchSpy }, [])).toEqual({
        ok: false,
        message: OMEGA_LOCAL_ONLY_REFUSAL,
      });
      expect(await resolveChatBackend({ env, fetch: fetchSpy }, ["--backend", "gateway"])).toEqual({
        ok: false,
        message: OMEGA_LOCAL_ONLY_REFUSAL,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("allows loopback gateway, loopback custom providers, echo, and local ollama under OMEGA_LOCAL_ONLY=1", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-local-only-loopback-"));
    try {
      writeFileSync(
        path.join(home, "providers.json"),
        JSON.stringify({
          providers: [
            {
              id: "local-vllm",
              label: "Local vLLM",
              kind: "openai-compatible",
              baseUrl: "http://127.0.0.1:8080/v1",
              apiKeyEnv: "LOCAL_VLLM_KEY",
              defaultModel: "qwen2.5",
              models: ["qwen2.5"],
            },
            {
              id: "remote-vllm",
              label: "Remote vLLM",
              kind: "openai-compatible",
              baseUrl: "https://remote-vllm.example/v1",
              apiKeyEnv: "REMOTE_VLLM_KEY",
              defaultModel: "qwen2.5",
              models: ["qwen2.5"],
            },
          ],
        }),
      );
      const env = {
        HOME: home,
        OMEGA_HOME: home,
        OMEGA_LOCAL_ONLY: "1",
        LOCAL_VLLM_KEY: "local-k",
        REMOTE_VLLM_KEY: "remote-k",
      } as NodeJS.ProcessEnv;

      expect((await resolveChatBackend({ env }, ["--backend", "echo"])).ok).toBe(true);
      expect((await resolveChatBackend({ env }, ["--backend", "local"])).ok).toBe(true);
      expect((await resolveChatBackend({ env }, ["--backend", "ollama"])).ok).toBe(true);
      expect(
        await resolveChatBackend(
          { env: { ...env, OLLAMA_HOST: "https://remote-ollama.example" } },
          ["--backend", "ollama"],
        ),
      ).toEqual({ ok: false, message: OMEGA_LOCAL_ONLY_REFUSAL });
      expect(
        (
          await resolveChatBackend(
            {
              env: {
                ...env,
                OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
                OMEGA_MODEL_API_KEY: "k",
              },
            },
            ["--backend", "gateway"],
          )
        ).ok,
      ).toBe(true);
      expect((await resolveChatBackend({ env }, ["--backend", "local-vllm"])).ok).toBe(true);
      expect(await resolveChatBackend({ env }, ["--backend", "remote-vllm"])).toEqual({
        ok: false,
        message: OMEGA_LOCAL_ONLY_REFUSAL,
      });
      expect(
        remoteChatRouteBlockReason({
          option: {
            vendor: "gateway",
            label: "gateway",
            defaultModel: "m",
            configured: true,
            via: "env",
          },
          env: { ...env, OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1" },
        }),
      ).toBeUndefined();
      expect(
        remoteChatRouteBlockReason({
          option: {
            vendor: "gateway",
            label: "gateway",
            defaultModel: "m",
            configured: true,
            via: "env",
          },
          env: { ...env, OMEGA_MODEL_BASE_URL: "https://remote.example/v1" },
        }),
      ).toContain("OMEGA_LOCAL_ONLY=1");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses omega chat --no-tui remote providers end-to-end with exit != 0 and zero HTTP requests", {
    timeout: 30_000,
  }, async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-local-only-e2e-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-local-only-ws-"));
    try {
      const fetchSpy = vi.fn<typeof fetch>(async () => {
        throw new Error("unexpected HTTP request in chatCommand under OMEGA_LOCAL_ONLY=1");
      });
      const baseEnv = {
        HOME: home,
        OMEGA_HOME: home,
        OMEGA_LOCAL_ONLY: "1",
        OPENAI_API_KEY: "sk-test",
        ANTHROPIC_API_KEY: "sk-ant-test",
        GEMINI_API_KEY: "gk-test",
        OMEGA_MODEL_API_KEY: "gw-test",
      } as NodeJS.ProcessEnv;

      for (const [backend, extraEnv] of [
        ["openai", {}],
        ["anthropic", {}],
        ["google", {}],
        ["gateway", { OMEGA_MODEL_BASE_URL: "https://remote.example/v1" }],
      ] as const) {
        const out = capture();
        const code = await chatCommand(["--no-tui", "--backend", backend, "-p", "hello"], {
          env: { ...baseEnv, ...extraEnv },
          workspace,
          stdout: out.stdout,
          isTty: false,
          fetch: fetchSpy,
        });
        expect(code, backend).not.toBe(0);
        expect(out.text(), backend).toContain("OMEGA_LOCAL_ONLY=1");
        expect(out.text(), backend).toContain("The message was not sent.");
      }
      expect(fetchSpy).not.toHaveBeenCalled();

      // Rebinding mid-session in line mode also refuses remote targets with 0 HTTP requests.
      const rebindOpenAi = await rebindLineProvider({
        vendor: "openai",
        model: "gpt-4o-mini",
        typed: "openai/gpt-4o-mini",
        workspaceRoot: workspace,
        io: { env: baseEnv, fetch: fetchSpy },
      });
      expect(rebindOpenAi).toEqual({ ok: false, reason: OMEGA_LOCAL_ONLY_REFUSAL });
      expect(fetchSpy).not.toHaveBeenCalled();

      // Loopback gateway IS still allowed to attempt the local loopback fetch.
      const loopbackFetch = vi.fn<typeof fetch>(async () => {
        throw new TypeError("fetch failed");
      });
      const gwOut = capture();
      const gwCode = await chatCommand(
        ["--no-tui", "--backend", "gateway", "--max-retries", "0", "-p", "hello"],
        {
          env: { ...baseEnv, OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1" },
          workspace,
          stdout: gwOut.stdout,
          isTty: false,
          fetch: loopbackFetch,
        },
      );
      expect(gwCode).toBe(1);
      expect(loopbackFetch).toHaveBeenCalled();
      expect(gwOut.text()).not.toContain("OMEGA_LOCAL_ONLY=1");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
