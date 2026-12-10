/**
 * `omega chat --backend gateway --model <id>` sends the same `model` as OMEGA_MODEL=<id> does.
 *
 * Measured on a model relay with `omega chat --backend gateway --model deepseek/deepseek-v4.1-flash`: the header showed
 * `deepseek/deepseek-v4.1-flash`, and the first message failed with "403 model relay: only the models
 * google/gemini-3.5-flash, openai/gpt-4o-mini-2024-07-18, …, deepseek/deepseek-v4.1-flash, … are allowed". The same id
 * in OMEGA_MODEL with `--backend gateway` got an answer. The stand-in relay below runs on 127.0.0.1, records each
 * request's `model`, and refuses a model it does not list with that 403 and its allow-list text.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveChatStartupRuntime } from "./startup-runtime.js";

const ALLOWED = ["google/gemini-3.5-flash", "openai/gpt-4o-mini-2024-07-18", "deepseek/deepseek-v4.1-flash", "gpt-4o-mini"];
const KEY = "sk-relay-test";

const request = {
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"]
} as unknown as ModelRequest;

let server: Server;
let baseUrl = "";
const recorded: string[] = [];
const scratch: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as { model?: unknown; stream?: boolean };
      const model = typeof body.model === "string" ? body.model : "";
      recorded.push(model);
      if (!ALLOWED.includes(model)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `model relay: only the models ${ALLOWED.join(", ")} are allowed`, type: "forbidden" } }));
        return;
      }
      const content = `relay answer from ${model}`;
      if (body.stream === true) {
        const base = { id: "r1", object: "chat.completion.chunk", created: 1, model };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "r1", object: "chat.completion", created: 1, model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the stand-in relay has no port");
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

interface RelayRun {
  /** The model the session shows in its header. */
  readonly header: string;
  /** The `model` field the relay received. */
  readonly wire: string | undefined;
  /** The answer's text, or the error the call failed with. */
  readonly outcome: string;
}

/** Starts `omega chat` with `args` and `extraEnv` against the stand-in relay and sends one message. */
async function runOnRelay(args: readonly string[], extraEnv: Record<string, string> = {}): Promise<RelayRun> {
  const home = mkdtempSync(path.join(tmpdir(), "omega-gateway-model-flag-"));
  scratch.push(home);
  const workspace = path.join(home, "workspace");
  mkdirSync(workspace, { recursive: true });
  const env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_MODEL_BASE_URL: baseUrl,
    OMEGA_MODEL_API_KEY: KEY,
    ...extraEnv
  } as NodeJS.ProcessEnv;
  const resolved = await resolveChatStartupRuntime(["--backend", "gateway", "--plain", ...args], { env, workspace });
  if (!resolved.ok) throw new Error(`expected the gateway to start, got: ${resolved.message}`);
  const before = recorded.length;
  let outcome: string;
  try {
    const response = await resolved.runtime.provider.generate(request);
    outcome = typeof response.content === "string" ? response.content : JSON.stringify(response.content);
  } catch (error) {
    outcome = `error: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { header: resolved.runtime.model, wire: recorded[before], outcome };
}

describe("--backend gateway: --model and OMEGA_MODEL send the same model id", () => {
  it("a provider-prefixed id (deepseek/deepseek-v4.1-flash): both send it, the relay answers, and the header shows it", async () => {
    const id = "deepseek/deepseek-v4.1-flash";
    const flag = await runOnRelay(["--model", id]);
    const envRun = await runOnRelay([], { OMEGA_MODEL: id });
    expect(envRun.wire).toBe(id);
    expect(flag.wire).toBe(envRun.wire);
    expect(flag.outcome).toBe(`relay answer from ${id}`);
    expect(envRun.outcome).toBe(`relay answer from ${id}`);
    expect(flag.header).toBe(flag.wire);
    expect(envRun.header).toBe(envRun.wire);
  });

  it("a plain id (gpt-4o-mini): both send it, the relay answers, and the header shows it", async () => {
    const id = "gpt-4o-mini";
    const flag = await runOnRelay(["--model", id]);
    const envRun = await runOnRelay([], { OMEGA_MODEL: id });
    expect(envRun.wire).toBe(id);
    expect(flag.wire).toBe(envRun.wire);
    expect(flag.outcome).toBe(`relay answer from ${id}`);
    expect(envRun.outcome).toBe(`relay answer from ${id}`);
    expect(flag.header).toBe(flag.wire);
    expect(envRun.header).toBe(envRun.wire);
  });

  it("--model wins over a different OMEGA_MODEL, and the header names the id the relay receives", async () => {
    const id = "deepseek/deepseek-v4.1-flash";
    const run = await runOnRelay(["--model", id], { OMEGA_MODEL: "google/gemini-3.5-flash" });
    expect(run.wire).toBe(id);
    expect(run.header).toBe(id);
    expect(run.outcome).toBe(`relay answer from ${id}`);
  });
});
