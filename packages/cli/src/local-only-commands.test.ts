/** OMEGA_LOCAL_ONLY outside chat: `omega run`, `omega code-worker` and the other commands that build a provider send nothing away. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBackendProvider } from "./backend-provider.js";
import { codeWorkerCommand } from "./code-worker-command.js";
import { codeWorkerProviderFromArgs } from "./code-worker-provider-setup.js";
import { LOCAL_ONLY_REFUSAL } from "./local-only.js";
import { modelRefusal } from "./model-policy.js";
import { resolveOsServeProvider } from "./os-serve-provider.js";
import { resolveSocietyModel } from "./society-run-command.js";

const LOCAL = "http://127.0.0.1:9/v1";
const AWAY = "https://remote-model.example";
let home = "";
/** Hosts that something was sent to. */
let reached: string[] = [];
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-local-only-commands-"));
  reached = [];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const { hostname } = new URL(input instanceof Request ? input.url : String(input));
    reached.push(hostname);
    if (hostname === "127.0.0.1") return real(input, init);
    throw new TypeError("fetch failed");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

const envOf = (more: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  OMEGA_HOME: path.join(home, ".omega"),
  OMEGA_LOCAL_ONLY: "1",
  ANTHROPIC_API_KEY: "sk-ant-made-up",
  OPENAI_API_KEY: "sk-made-up",
  COHERE_API_KEY: "made-up",
  ...more,
});
const withoutMode = (): NodeJS.ProcessEnv => envOf({ OMEGA_LOCAL_ONLY: "0" });

describe("omega run --backend", () => {
  const cases: readonly (readonly [string, readonly string[], Record<string, string>])[] = [
    ["anthropic", [], {}],
    ["openai", [], {}],
    ["cohere", ["--model", "command-a"], {}],
    ["bedrock", ["--model", "anthropic.claude-3"], {}],
    ["claude-code", [], {}],
    ["gateway", ["--model", "any"], { OMEGA_MODEL_BASE_URL: AWAY, OMEGA_MODEL_API_KEY: "k" }],
    ["anthropic", ["--model", "claude-opus-5-6"], { ANTHROPIC_BASE_URL: AWAY }],
    ["ollama", ["--model", "llama3"], { OLLAMA_HOST: AWAY }],
  ];
  it.each(cases)("refuses %s %j %j, and asks nobody", async (backend, model, more) => {
    const resolved = await resolveBackendProvider(["--backend", backend, ...model], envOf(more));
    expect(resolved).toEqual({ ok: false, message: LOCAL_ONLY_REFUSAL, exitCode: 2 });
    expect(reached).toEqual([]);
  });

  it("lets a server on this computer answer", async () => {
    const ollama = await resolveBackendProvider(["--backend", "ollama", "--model", "l"], envOf());
    expect(ollama).toMatchObject({ ok: true });
    const own = envOf({ OPENAI_BASE_URL: LOCAL });
    expect(
      await resolveBackendProvider(["--backend", "openai", "--model", "own"], own),
    ).toMatchObject({ ok: true });
  });

  it("is as before when the mode is off", async () => {
    const args = ["--backend", "anthropic", "--model", "claude-opus-5-6"];
    expect(await resolveBackendProvider(args, withoutMode())).toMatchObject({ ok: true });
  });
});

describe("the model of an agent file, and --provider", () => {
  it.each([
    "openai:gpt-5.4-mini",
    "anthropic:claude-opus-5-6",
    "cohere:command-a",
    "bedrock:x",
    "vertex:x",
    "no-such-vendor:x",
    "gpt-5.4-mini",
  ])("%s is refused by the check that every command asks before it builds a provider", (model) => {
    expect(modelRefusal(envOf(), model)).toBe(LOCAL_ONLY_REFUSAL);
    expect(modelRefusal(withoutMode(), model)).toBeUndefined();
  });

  it("may be one of this computer, or echo", () => {
    const at = (address: string) => modelRefusal(envOf(), "own", "gateway", { address });
    expect(modelRefusal(envOf(), "ollama:llama3")).toBeUndefined();
    expect(modelRefusal(envOf(), "echo")).toBeUndefined();
    expect(at(LOCAL)).toBeUndefined();
    expect(at(AWAY)).toBe(LOCAL_ONLY_REFUSAL);
    expect(at("https://localhost.evil.example")).toBe(LOCAL_ONLY_REFUSAL);
  });
});

describe("the commands that choose a model of their own", () => {
  it("omega society run is refused without --model too, where it takes the model of the chat", async () => {
    mkdirSync(path.join(home, ".omega"));
    const saved = JSON.stringify({ backend: "anthropic", model: "claude-opus-5-6" });
    writeFileSync(path.join(home, ".omega", "chat.config.json"), saved);
    expect(await resolveSocietyModel(undefined, envOf(), home)).toEqual({
      ok: false,
      message: LOCAL_ONLY_REFUSAL,
    });
    expect(await resolveSocietyModel("anthropic:claude-opus-5-6", envOf(), home)).toEqual({
      ok: false,
      message: LOCAL_ONLY_REFUSAL,
    });
    expect(await resolveSocietyModel(undefined, withoutMode(), home)).toMatchObject({ ok: true });
    expect(reached).toEqual([]);
  });

  it("omega serve is refused", async () => {
    const serve = (env: NodeJS.ProcessEnv) =>
      resolveOsServeProvider({ backend: "anthropic", env } as never);
    expect(await serve(envOf())).toEqual({ ok: false, reason: LOCAL_ONLY_REFUSAL });
    expect(await serve(withoutMode())).toMatchObject({ ok: true });
  });
});

describe("omega code-worker", () => {
  const cases: readonly (readonly [string, readonly string[]])[] = [
    ["the default", []],
    ["anthropic", ["--provider", "anthropic"]],
    ["openai", ["--provider", "openai", "--model", "gpt-5.6-terra"]],
    ["a server elsewhere", ["--model", "m", "--base-url", `${AWAY}/v1`]],
  ];
  it.each(cases)("refuses %s", async (_name, args) => {
    await expect(codeWorkerProviderFromArgs(args, { env: envOf() })).rejects.toThrow(
      LOCAL_ONLY_REFUSAL,
    );
    expect(reached).toEqual([]);
  });

  it("refuses a ChatGPT sign-in beside the address of a local server too: it does not go there", async () => {
    const env = envOf({
      OPENAI_BASE_URL: LOCAL,
      OMEGA_CODE_WORKER_OAUTH_TOKEN: "t",
      OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "a",
    });
    const args = ["--auth-mode", "oauth", "--model", "gpt-5.6-terra"];
    await expect(codeWorkerProviderFromArgs(args, { env })).rejects.toThrow(LOCAL_ONLY_REFUSAL);
  });

  it.each([
    ["does not let a file named with --env-file turn the mode off", "0", envOf],
    ["lets such a file turn it on", "1", withoutMode],
  ] as const)("%s", async (_name, value, env) => {
    const file = path.join(home, "worker.env");
    writeFileSync(file, `OMEGA_LOCAL_ONLY=${value}\n`);
    const args = ["--provider", "anthropic", "--env-file", file];
    await expect(codeWorkerProviderFromArgs(args, { env: env() })).rejects.toThrow(
      LOCAL_ONLY_REFUSAL,
    );
  });

  it.runIf(process.platform !== "win32")(
    "starts no Claude Code, which sends every task on",
    async () => {
      const [claude, ran] = [path.join(home, "claude"), path.join(home, "ran")];
      const result = '{"type":"result","subtype":"success","is_error":false,"result":"hi"}';
      writeFileSync(claude, `#!/bin/sh\necho x > '${ran}'\necho '${result}'\n`);
      chmodSync(claude, 0o755);
      const args = ["chat", "--provider", "claude-code", "--claude-bin", claude];
      args.push("--task", "private words", "--sandbox-root", home);
      const run = async (env: NodeJS.ProcessEnv): Promise<string> => {
        let said = "";
        const out = { write: (text: string) => ((said += text), true) };
        await codeWorkerCommand(args, { env, stdout: out, stderr: out } as never).catch(
          (error: unknown) => (said += String(error)),
        );
        return said;
      };
      expect(await run(envOf())).toContain(LOCAL_ONLY_REFUSAL);
      expect(existsSync(ran)).toBe(false);
      await run(withoutMode());
      expect(existsSync(ran)).toBe(true); // the control: it is this check that kept it from starting
    },
  );

  it("works with a server on this computer", async () => {
    const answer = { message: { role: "assistant", content: "from here" }, finish_reason: "stop" };
    const server: Server = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [answer] }));
    });
    try {
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const args = ["--model", "own", "--base-url", url];
      const provider = await codeWorkerProviderFromArgs(args, { env: envOf() });
      const request = {
        agent: { id: "a", name: "A", instructions: "x", model: "own" },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        modalities: ["text"],
      };
      expect((await provider.generate(request as never)).content).toBe("from here");
      expect(new Set(reached)).toEqual(new Set(["127.0.0.1"]));
    } finally {
      server.close();
    }
  });
});
