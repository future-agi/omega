import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpHttpClient } from "@omega/core";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";

/**
 * LIVE: the built `omega` binary's three long-running surfaces answer from a real vendor, as child
 * processes the way a deployment starts them, on every vendor the machine has a key for:
 *
 *   - `omega web --backend <vendor> --model <id>`: a browser turn (POST /api/chat) is answered by the model;
 *   - `omega worker --provider <vendor> --model <id>`: a queued durable run is drained and its recorded
 *     output is the model's answer;
 *   - `omega mcp serve --http --backend <vendor> --model <id>`: an MCP client calls the served agent's tool
 *     and gets the model's answer.
 *
 * Each case asks for the capital of France, so an echo of the prompt (or no model at all) cannot pass.
 * No case is retried: a failure is a failure, and its message carries what the process printed and the run record's error.
 * Free-tier vendors cap output per minute, so Groq, Cohere and OpenRouter run with `--max-output-tokens`.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/cli exec vitest run src/deploy-surfaces.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[deploy-surfaces.live] ${liveMatrixSummary(matrix)}`);

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const QUESTION = "Which city is the capital of France? Reply with one short sentence that names the city.";
/** `--provider` spellings of `omega worker` that differ from the matrix vendor's name. */
const WORKER_KIND: Readonly<Record<string, string>> = { ollama: "chat-completions", google: "google" };
/** `--max-output-tokens` per vendor whose account limits output: Groq 1000/min, OpenRouter's daily credit, Cohere's trial. */
const OUTPUT_CAP: Readonly<Record<string, string>> = { groq: "512", openrouter: "256", cohere: "512" };
const capFlags = (vendor: string): string[] => (OUTPUT_CAP[vendor] !== undefined ? ["--max-output-tokens", OUTPUT_CAP[vendor]!] : []);
const children: ChildProcess[] = [];

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-deploy-live-"));
});
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  await rm(tmp, { recursive: true, force: true });
});

/** The vendor's model id without its routing prefix: `openai:gpt-5.4-nano` is `gpt-5.4-nano`. */
function bareModel(model: string): string {
  return model.includes(":") && !model.startsWith("ollama") ? model.slice(model.indexOf(":") + 1) : model.replace(/^ollama\//, "");
}

/** The child's environment: the shell's (the keys are in it) with a throwaway home, so no stored login outranks the key. */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, HOME: tmp, OMEGA_HOME: path.join(tmp, ".omega-home"), OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1", NO_COLOR: "1", ...extra };
}

/** Ollama is a chat-completions server on a local address; every other vendor is selected by name. */
function ollamaEnv(vendor: string): Record<string, string> {
  return vendor === "ollama" ? { OMEGA_MODEL_BASE_URL: `${(process.env.OMEGA_TEST_OLLAMA_URL ?? "http://127.0.0.1:11434").replace(/\/+$/, "")}/v1`, OMEGA_MODEL_API_KEY: "ollama" } : {};
}

function omega(args: string[], env: NodeJS.ProcessEnv): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: tmp, env, encoding: "utf8", timeout: 170_000 });
}

/** Start a long-running command and resolve with the first stdout match of `ready`; the child is killed after the test. */
function start(args: string[], env: NodeJS.ProcessEnv, ready: RegExp): Promise<{ readonly child: ChildProcess; readonly match: RegExpExecArray; output(): string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: tmp, env, stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    let output = "";
    const timer = setTimeout(() => reject(new Error(`did not start in 60 s:\n${output}`)), 60_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = ready.exec(output);
      if (match === null) return;
      clearTimeout(timer);
      resolve({ child, match, output: () => output });
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("exit", (code) => reject(new Error(`exited ${code} before it was ready:\n${output}`)));
  });
}

/** Exchanges the one-time launch address `omega web` printed for its session cookie (the part before `;`). */
async function webSession(launchUrl: string): Promise<string> {
  const exchanged = await fetch(launchUrl, { redirect: "manual" });
  expect(exchanged.status, "the printed launch address grants the session").toBe(303);
  return (exchanged.headers.get("set-cookie") ?? "").split(";")[0]!;
}

function expectAnswer(vendor: string, answer: string): void {
  expect(answer, `${vendor}: the reply is not an echo of the prompt`).not.toMatch(/Echo:|Which city is the capital/);
  expect(answer.toLowerCase()).toContain("paris");
}

describe("the deploy surfaces on a real vendor", () => {
  for (const vendor of matrix) {
    describe.skipIf(!vendor.available)(vendor.title, () => {
      const model = bareModel(vendor.model);

      it("omega web answers a browser turn from the model", { timeout: 180_000 }, async () => {
        await writeFile(path.join(tmp, "agent.json"), JSON.stringify({ id: "web-live", name: "Web Live", instructions: "Answer general-knowledge questions from your own knowledge, in one short sentence. Reply with that sentence only.", model: "must-be-overridden", tools: [] }));
        const { child, match } = await start(["web", "--backend", vendor.vendor, "--model", model, "--spec", "agent.json", "--port", "0", "--workspace", tmp, ...capFlags(vendor.vendor)], childEnv(ollamaEnv(vendor.vendor)), /running at (http:\/\/\S+)/);
        const cookie = await webSession(match[1]!);
        const response = await fetch(`${new URL(match[1]!).origin}/api/chat`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ message: QUESTION, sessionId: "live" }), signal: AbortSignal.timeout(150_000) });
        const body = await response.text();
        expect(response.status, `${vendor.vendor}: ${body.slice(0, 300)}`).toBe(200);
        expectAnswer(vendor.vendor, (JSON.parse(body) as { reply: string }).reply);
        const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
        child.kill("SIGTERM");
        expect(await exited, "SIGTERM stops the server cleanly").toBe(0);
      });

      it("omega worker drains a queued run and records the model's answer", { timeout: 180_000 }, async () => {
        await writeFile(path.join(tmp, "agent.json"), JSON.stringify({ id: "worker-live", name: "Worker Live", instructions: "Answer general-knowledge questions from your own knowledge, in one short sentence. Reply with that sentence only.", model: "worker-model" }));
        const store = ".omega/runs.sqlite";
        const queued = omega(["run", "--spec", "agent.json", "--input", QUESTION, "--durable", "--queued", "--run-store", store], childEnv());
        expect(queued.status, String(queued.stderr)).toBe(0);
        const runId = /durable_run_[0-9a-f-]+/.exec(String(queued.stdout))?.[0];
        expect(runId).toBeDefined();
        const kind = WORKER_KIND[vendor.vendor] ?? vendor.vendor;
        const worker = omega(["worker", "--run-store", store, "--provider", kind, "--model", model, "--provider-id", "worker-model", "--worker-id", "live-1", "--max-runs", "1", ...capFlags(vendor.vendor)], childEnv(ollamaEnv(vendor.vendor)));
        const got = omega(["runs", "get", runId!, "--run-store", store, "--json"], childEnv());
        const record = got.status === 0 ? (JSON.parse(String(got.stdout)) as { run: { status: string; error?: string } }).run : undefined;
        const why = `${vendor.vendor}: worker stdout ${String(worker.stdout).slice(0, 400)} stderr ${String(worker.stderr).slice(0, 400)} run ${record?.status} ${String(record?.error ?? "").slice(0, 400)}`;
        expect(worker.status, why).toBe(0);
        expect(String(worker.stdout), why).toContain(`${runId}: succeeded`);
        expect(got.status, String(got.stderr)).toBe(0);
        const { run } = JSON.parse(String(got.stdout)) as { run: { status: string; error: string; output: { content: string } } };
        expect(run.status, run.error).toBe("succeeded");
        expectAnswer(vendor.vendor, run.output.content);
      });

      it("omega mcp serve answers an MCP client's tool call from the model", { timeout: 180_000 }, async () => {
        await writeFile(path.join(tmp, "agent.json"), JSON.stringify({ id: "mcp-live", name: "Mcp Live", description: "Answers one question.", instructions: "Answer general-knowledge questions from your own knowledge, in one short sentence. Reply with that sentence only.", model: "echo" }));
        const { match } = await start(["mcp", "serve", "--spec", "agent.json", "--backend", vendor.vendor, "--model", model, "--http", "--port", "0", ...capFlags(vendor.vendor)], childEnv(ollamaEnv(vendor.vendor)), /(http:\/\/127\.0\.0\.1:\d+\/mcp)/);
        const client = new McpHttpClient({ url: match[1]!, requestTimeoutMs: 150_000 });
        expect((await client.listTools()).map((tool) => tool.name)).toEqual(["ask_mcp-live"]);
        const result = await client.callTool("ask_mcp-live", { input: QUESTION });
        const text = (result.content ?? []).map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : "")).join("");
        expect(result.isError, `${vendor.vendor}: ${text.slice(0, 300)}`).toBe(false);
        expectAnswer(vendor.vendor, text);
      });
    });
  }
});
