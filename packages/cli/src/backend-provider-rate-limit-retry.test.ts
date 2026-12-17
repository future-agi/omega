/**
 * A rate limit (429) on an OpenAI-compatible endpoint (`OPENAI_BASE_URL`: a proxy, LiteLLM, vLLM, a company gateway) is
 * sent again by every `--backend` command and by `omega society run`, the way the chat sends it again, instead of failing
 * the agent or the society member on the first 429. Each case runs the real resolver against a local stand-in that
 * answers 429 and then 200, and counts the requests it got.
 */
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { isRetryingModelProvider, type ModelProvider, type ModelRequest } from "@omega/core";
import { resolveBackendProvider, wrapCliModelRetry } from "./backend-provider.js";
import { resolveSocietyModel } from "./society-run-command.js";

/** An OpenAI key variable for the stand-in only, built so no secret-shaped literal is in the file. */
const FAKE_OPENAI_KEY = ["sk", "rate", "limit", "test"].join("-");

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-backend-429-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

/** A stand-in that answers the first `limited` model requests 429 with `Retry-After: retryAfter`, then a chat completion. */
async function rateLimitedStandIn(limited: number, retryAfter: string): Promise<{ readonly baseUrl: string; readonly hits: () => number; readonly at: number[] }> {
  let hits = 0;
  const at: number[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits += 1;
      at.push(Date.now());
      if (hits <= limited) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": retryAfter });
        res.end(JSON.stringify({ error: { message: "Rate limit reached, retry later", type: "rate_limit_error" } }));
        return;
      }
      if (req.url?.endsWith("/responses") === true) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-standin",
        object: "chat.completion",
        model: "standin",
        choices: [{ index: 0, message: { role: "assistant", content: "ok after 429" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
      }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, hits: () => hits, at };
}

/** A fresh home and workspace with no saved config, pointed at the stand-in. */
async function standInEnv(baseUrl: string): Promise<{ readonly env: NodeJS.ProcessEnv; readonly workspace: string }> {
  const base = await mkdtemp(path.join(root, "home-"));
  const omegaHome = path.join(base, ".omega");
  const workspace = path.join(base, "work");
  await mkdir(omegaHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  return {
    env: { HOME: base, OMEGA_HOME: omegaHome, OMEGA_BRAIN_DIR: path.join(base, "brain"), OMEGA_NO_UPDATE_CHECK: "1", OPENAI_API_KEY: FAKE_OPENAI_KEY, OPENAI_BASE_URL: baseUrl },
    workspace
  };
}

function ask(provider: ModelProvider): Promise<{ readonly content?: unknown }> {
  return provider.generate({
    agent: { id: "a", name: "a", instructions: "Answer briefly.", model: "standin", tools: [], modalities: ["text"] },
    messages: [{ role: "user", content: "Say hi" }],
    tools: [],
    modalities: ["text"]
  } as unknown as ModelRequest);
}

describe("a 429 on an OpenAI-compatible --backend is sent again", () => {
  it("omega run --backend openai (resolveBackendProvider): 429, 429, then 200 succeeds on the third request", async () => {
    const standIn = await rateLimitedStandIn(2, "0");
    const { env } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(["--backend", "openai", "--model", "standin"], env);
    if (!resolved.ok) throw new Error(resolved.message);
    expect(isRetryingModelProvider(resolved.provider)).toBe(true);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("ok after 429");
    expect(standIn.hits()).toBe(3);
  });

  it("waits at least what Retry-After asks before sending again", async () => {
    const standIn = await rateLimitedStandIn(1, "1");
    const { env } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(["--backend", "openai", "--model", "standin"], env);
    if (!resolved.ok) throw new Error(resolved.message);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("ok after 429");
    expect(standIn.hits()).toBe(2);
    expect(standIn.at[1]! - standIn.at[0]!).toBeGreaterThanOrEqual(950);
  });

  it("omega society run --model openai:standin: a member's 429 then 200 succeeds", async () => {
    const standIn = await rateLimitedStandIn(1, "0");
    const { env, workspace } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveSocietyModel("openai:standin", env, workspace);
    if (!resolved.ok) throw new Error(resolved.message);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("ok after 429");
    expect(standIn.hits()).toBe(2);
  });

  it("omega society run with the saved backend and model (no --model): a 429 then 200 succeeds", async () => {
    const standIn = await rateLimitedStandIn(1, "0");
    const { env, workspace } = await standInEnv(standIn.baseUrl);
    await mkdir(path.join(workspace, ".omega"), { recursive: true });
    await writeFile(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify({ backend: "openai", model: "standin" }), "utf8");
    const resolved = await resolveSocietyModel(undefined, env, workspace);
    if (!resolved.ok) throw new Error(resolved.message);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("ok after 429");
    expect(standIn.hits()).toBe(2);
  });

  it("OMEGA_MODEL_RETRY=off keeps the first 429 final: one request", async () => {
    const standIn = await rateLimitedStandIn(1, "0");
    const { env } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(["--backend", "openai", "--model", "standin"], { ...env, OMEGA_MODEL_RETRY: "off" });
    if (!resolved.ok) throw new Error(resolved.message);
    await expect(ask(resolved.provider)).rejects.toThrow(/429/);
    expect(standIn.hits()).toBe(1);
  });

  it("--max-retries 0, or a saved maxRetries of 0, keeps the first 429 final: one request each", async () => {
    const flag = await rateLimitedStandIn(1, "0");
    const flagEnv = (await standInEnv(flag.baseUrl)).env;
    const resolved = await resolveBackendProvider(["--backend", "openai", "--model", "standin", "--max-retries", "0"], flagEnv);
    if (!resolved.ok) throw new Error(resolved.message);
    await expect(ask(resolved.provider)).rejects.toThrow(/429/);
    expect(flag.hits()).toBe(1);

    const saved = await rateLimitedStandIn(1, "0");
    const { env, workspace } = await standInEnv(saved.baseUrl);
    await mkdir(path.join(workspace, ".omega"), { recursive: true });
    await writeFile(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify({ backend: "openai", model: "standin", maxRetries: 0 }), "utf8");
    const society = await resolveSocietyModel(undefined, env, workspace);
    if (!society.ok) throw new Error(society.message);
    await expect(ask(society.provider)).rejects.toThrow(/429/);
    expect(saved.hits()).toBe(1);
  });

  it("keeps --max-output-tokens over the retry layer: the resent request is still capped", async () => {
    const bodies: Array<{ max_tokens?: number; max_completion_tokens?: number }> = [];
    let hits = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      req.on("end", () => {
        hits += 1;
        bodies.push(JSON.parse(body) as { max_tokens?: number; max_completion_tokens?: number });
        if (hits === 1) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
          res.end(JSON.stringify({ error: { message: "Rate limit reached, retry later" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "c", object: "chat.completion", model: "standin", choices: [{ index: 0, message: { role: "assistant", content: "capped ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const { env } = await standInEnv(`http://127.0.0.1:${port}/v1`);
    const resolved = await resolveBackendProvider(["--backend", "openai", "--model", "standin", "--max-output-tokens", "64"], env);
    if (!resolved.ok) throw new Error(resolved.message);
    const reply = await ask(resolved.provider);
    expect(String(reply.content)).toContain("capped ok");
    expect(hits).toBe(2);
    expect(bodies.map((body) => body.max_completion_tokens ?? body.max_tokens)).toEqual([64, 64]);
  });

  it("never stacks a second retry layer, and leaves the echo model as it is", async () => {
    const standIn = await rateLimitedStandIn(0, "0");
    const { env } = await standInEnv(standIn.baseUrl);
    const resolved = await resolveBackendProvider(["--backend", "openai", "--model", "standin"], env);
    if (!resolved.ok) throw new Error(resolved.message);
    expect(wrapCliModelRetry(resolved.provider, env)).toBe(resolved.provider);
    const core = await resolveBackendProvider(["--backend", "cohere", "--model", "command-a"], { ...env, COHERE_API_KEY: FAKE_OPENAI_KEY });
    if (!core.ok) throw new Error(core.message);
    expect(isRetryingModelProvider(core.provider)).toBe(true);
    expect(wrapCliModelRetry(core.provider, env)).toBe(core.provider);
    const echo: ModelProvider = { id: "echo", supports: ["text"], generate: async () => ({ content: "echo" }) };
    expect(wrapCliModelRetry(echo, env)).toBe(echo);
  });
});
