import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { chatCommand } from "./chat-command.js";
import { resolveChatBackend } from "./chat/backend-resolution.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";

describe("chat line mode auto-model routing", () => {
  let server: Server | undefined;
  const dirs: string[] = [];

  afterEach(async () => {
    setManagedSettingsSystemPathForTests(undefined);
    vi.unstubAllGlobals();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeIsolatedEnv(homeDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      OMEGA_HOME: path.join(homeDir, ".omega"),
      ...extra,
    };
  }

  async function startOpenAiStub(): Promise<{ readonly url: string; readonly hits: () => number }> {
    let count = 0;
    server = createServer((req, res) => {
      const bodyChunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => bodyChunks.push(chunk));
      req.on("end", () => {
        count += 1;
        const parsed = (() => {
          try {
            return JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as { stream?: boolean };
          } catch {
            return {};
          }
        })();
        if (parsed.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-stub",
              object: "chat.completion.chunk",
              model: "stub-model",
              choices: [
                { index: 0, delta: { role: "assistant", content: "stub-ok" }, finish_reason: null },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-stub",
              object: "chat.completion.chunk",
              model: "stub-model",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-stub",
            object: "chat.completion",
            model: "stub-model",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "stub-ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`,
      hits: () => count,
    };
  }

  it("keeps --backend gateway when --model auto is enabled instead of routing to an unrunning local server", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-line-auto-gw-"));
    dirs.push(dir);
    const stub = await startOpenAiStub();
    const out: string[] = [];
    const lines = ["hi", "/exit"];

    const code = await chatCommand(
      ["--no-tui", "--backend", "gateway", "--model", "auto", "--trust-directory", "trusted"],
      {
        isTty: false,
        workspace: dir,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: makeIsolatedEnv(dir, {
          OMEGA_MODEL_BASE_URL: `${stub.url}/v1`,
          OMEGA_MODEL: "stub-model",
        }),
        sleep: async () => {},
        stdout: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
        stdin: (async function* () {
          for (const line of lines) yield `${line}\n`;
        })() as never,
      },
    );

    const stdoutText = out.join("");
    expect(code, `stdout: ${stdoutText}`).toBe(0);
    expect(stub.hits()).toBeGreaterThanOrEqual(1);
    expect(stdoutText).toContain("stub-ok");
    expect(stdoutText).not.toContain("(ollama)");
    expect(stdoutText).not.toContain("(lmstudio)");
  }, 60_000);

  it("chooses only among the providers the managed settings allow", async () => {
    const asked = async (auth: Record<string, unknown>): Promise<string[]> => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-line-auto-rules-"));
      dirs.push(dir);
      writeFileSync(path.join(dir, "rules.json"), JSON.stringify({ auth }));
      setManagedSettingsSystemPathForTests(path.join(dir, "rules.json"));
      await new OmegaConnectStore({ dir: path.join(dir, ".omega") }).setCredential({
        vendor: "anthropic",
        authMode: "apiKey",
        secret: new RedactedSecret("test-anthropic", "test"),
        source: "manual",
      });
      const sent: string[] = [];
      vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        const { hostname } = new URL(String(input instanceof Request ? input.url : input));
        if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${hostname}`);
        sent.push(hostname);
        return Response.json({ error: { message: "stub" } }, { status: 400 });
      }) as typeof fetch);
      await chatCommand(["--no-tui", "--model", "auto", "--trust-directory", "trusted"], {
        isTty: false,
        workspace: dir,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: makeIsolatedEnv(dir, {
          GEMINI_API_KEY: "test-gemini",
          OMEGA_MODELS_DEV_REFRESH: "0",
        }),
        sleep: async () => {},
        stdout: { write: () => true } as never,
        stdin: (async function* () {
          // An ordinary question goes to Google here; a short one would stay with the provider in use.
          yield "please write a short note about the change we made to the parser yesterday\n";
          yield "/exit\n";
        })() as never,
      });
      return [...new Set(sent)];
    };
    expect(await asked({})).toContain("generativelanguage.googleapis.com");
    expect(await asked({ allowedProviders: ["anthropic"] })).toEqual(["api.anthropic.com"]);
  }, 60_000);

  it("says that a key pays when the settings forbid the sign-in of the same provider while the chat runs", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-line-auto-payer-"));
    dirs.push(dir);
    const rules = (allowedLoginMethods: readonly string[]) => writeFileSync(path.join(dir, "rules.json"), JSON.stringify({ auth: { allowedLoginMethods } }));
    rules(["api-key", "oauth-browser"]);
    setManagedSettingsSystemPathForTests(path.join(dir, "rules.json"));
    await new OmegaConnectStore({ dir: path.join(dir, ".omega") }).setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("test-sign-in", "test"),
      source: "login",
      meta: { chatgptAccountId: "acct_test" },
    });
    const sent: string[] = [];
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { hostname } = new URL(String(input instanceof Request ? input.url : input));
      if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${hostname}`);
      sent.push(hostname);
      return Response.json({ error: { message: "stub" } }, { status: 400 });
    }) as typeof fetch);
    const said: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => (said.push(String(chunk)), true)) as typeof process.stderr.write);
    await chatCommand(["--no-tui", "--model", "auto", "--trust-directory", "trusted"], {
      isTty: false,
      workspace: dir,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env: makeIsolatedEnv(dir, { OPENAI_API_KEY: "test-openai", OMEGA_MODELS_DEV_REFRESH: "0" }),
      sleep: async () => {},
      stdout: { write: () => true } as never,
      stdin: (async function* () {
        yield "thanks\n";
        rules(["api-key"]);
        yield "thanks\n";
        yield "thanks\n";
        yield "/exit\n";
      })() as never,
    });
    vi.restoreAllMocks();
    expect([...new Set(sent)]).toEqual(["chatgpt.com", "api.openai.com"]);
    expect(said.join("").split("uses the key in OPENAI_API_KEY")).toHaveLength(2); // once
  }, 60_000);

  it("does not start, and says why, when the managed settings allow none of the providers that are set up", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-line-auto-none-"));
    dirs.push(dir);
    const rules = path.join(dir, "rules.json");
    setManagedSettingsSystemPathForTests(rules);
    const start = async (allowedProviders: readonly string[]) => {
      writeFileSync(rules, JSON.stringify({ auth: { allowedProviders } }));
      const keys = { GEMINI_API_KEY: "test-gemini", GROQ_API_KEY: "test-groq", OMEGA_MODELS_DEV_REFRESH: "0" };
      return resolveChatBackend({ workspace: dir, env: makeIsolatedEnv(dir, keys) }, ["--model", "auto"]);
    };
    expect(await start(["groq"])).toMatchObject({ ok: true, resolvedCredentialVendor: "groq" });
    expect(await start(["google"])).toMatchObject({ ok: true, resolvedCredentialVendor: "google" });
    expect(await start(["mistral"])).toMatchObject({ ok: false, message: expect.stringContaining("allow only these providers: mistral") });
  }, 60_000);

  it("stays on echo when /model auto is enabled in line mode with no configured vendors", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-line-auto-nokey-"));
    dirs.push(dir);
    const out: string[] = [];
    const lines = ["/model auto", "hi", "/exit"];

    const code = await chatCommand(["--no-tui", "--trust-directory", "trusted"], {
      isTty: false,
      workspace: dir,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env: makeIsolatedEnv(dir),
      sleep: async () => {},
      stdout: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
      stdin: (async function* () {
        for (const line of lines) yield `${line}\n`;
      })() as never,
    });

    const stdoutText = out.join("");
    expect(code, `stdout: ${stdoutText}`).toBe(0);
    expect(stdoutText).toContain("kept active model");
    expect(stdoutText).not.toContain("(ollama)");
    expect(stdoutText).not.toContain("(lmstudio)");
  }, 60_000);

  it("keeps --backend gateway when /model auto is toggled in-session instead of switching to ollama", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-line-auto-gw-slash-"));
    dirs.push(dir);
    const stub = await startOpenAiStub();
    const out: string[] = [];
    const lines = ["/model auto", "hi", "/exit"];

    const code = await chatCommand(
      ["--no-tui", "--backend", "gateway", "--trust-directory", "trusted"],
      {
        isTty: false,
        workspace: dir,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: makeIsolatedEnv(dir, {
          OMEGA_MODEL_BASE_URL: `${stub.url}/v1`,
          OMEGA_MODEL: "stub-model",
        }),
        sleep: async () => {},
        stdout: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
        stdin: (async function* () {
          for (const line of lines) yield `${line}\n`;
        })() as never,
      },
    );

    const stdoutText = out.join("");
    expect(code, `stdout: ${stdoutText}`).toBe(0);
    expect(stub.hits()).toBeGreaterThanOrEqual(1);
    expect(stdoutText).toContain("stub-ok");
    expect(stdoutText).not.toContain("(ollama)");
    expect(stdoutText).not.toContain("(lmstudio)");
  }, 60_000);
});
