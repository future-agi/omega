/**
 * What a how-to page's `*.live.test.ts` needs to run the page's own commands for real.
 *
 * A how-to shows commands a reader types: `node --import tsx examples/docs/how-to/...`,
 * `curl ...`, `ollama pull ...`. The keyless tests beside each example run the same code against
 * stand-ins on loopback. A live test runs the page's command itself, as a subprocess from the
 * repository root, against a real model or service. It runs only when you ask for it, and never
 * inside the snippet runner:
 *
 *     OMEGA_DOCS_LIVE=1 node --import tsx --test examples/docs/how-to/<area>/<dir>/<name>.live.test.ts
 *
 * `liveSkip()` and `ollamaSkip()` return the reason a live test cannot run, or `undefined`, so a test
 * can pass the value straight to `test(name, { skip }, fn)`.
 */

import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { networkGuardInstalled } from "./no-network.ts";

/** The repository root: page commands run from here, as the pages say. */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Why a live test is skipped, or `undefined` when it may run. */
export function liveSkip(): string | undefined {
  if (process.env.OMEGA_DOCS_LIVE !== "1") return "set OMEGA_DOCS_LIVE=1 to run the page's commands for real";
  if (networkGuardInstalled()) return "the snippet runner blocks the network; run this file with node --import tsx --test";
  return undefined;
}

/** The local Ollama server's OpenAI-style root and the model a live test uses on it. */
export const OLLAMA_BASE_URL = `${(process.env.OLLAMA_HOST ?? "http://localhost:11434").replace(/\/+$/, "")}/v1`;
export const OLLAMA_MODEL = process.env.OMEGA_DOCS_LIVE_OLLAMA || "qwen2.5:3b";

/** Why an Ollama live test is skipped: live runs not asked for, no server, or the model not pulled. */
export async function ollamaSkip(model = OLLAMA_MODEL): Promise<string | undefined> {
  const skip = liveSkip();
  if (skip !== undefined) return skip;
  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/models`, { signal: AbortSignal.timeout(3000) });
    const body = (await response.json()) as { data?: { id: string }[] };
    if (!body.data?.some((entry) => entry.id === model)) return `Ollama has no ${model}: run ollama pull ${model}`;
    return undefined;
  } catch {
    return `no Ollama server at ${OLLAMA_BASE_URL}: start Ollama`;
  }
}

/** What a command printed, and how it exited. */
export interface CommandRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run one command from the repository root, as a reader would, and return what it printed. `env`
 * is added to this process's environment. The command's output is echoed so a recorded live run
 * shows it.
 */
export function runCommand(command: string, args: readonly string[], options: { env?: Record<string, string>; timeoutMs?: number; input?: string } = {}): CommandRun {
  // A reader's shell has no NODE_TEST_CONTEXT. node --test sets it in this process, and the
  // cookbook's live mode turns itself off when it is set, so the child must not inherit it.
  const env: Record<string, string | undefined> = { ...process.env, ...options.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(command, args, {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 180_000,
    ...(options.input === undefined ? {} : { input: options.input })
  });
  const stdout = run.stdout ?? "";
  const stderr = run.stderr ?? "";
  process.stdout.write(`$ ${[command, ...args].join(" ")}\n${stdout}`);
  if (run.status !== 0) process.stdout.write(`(exit ${String(run.status)})\n${stderr}`);
  return { code: run.status, stdout, stderr };
}

/** Why a key-gated live test is skipped: live runs not asked for, or a key variable is empty. */
export function keySkip(...variables: readonly string[]): string | undefined {
  const skip = liveSkip();
  if (skip !== undefined) return skip;
  const missing = variables.filter((name) => !process.env[name]);
  return missing.length === 0 ? undefined : `set ${missing.join(" and ")} to run the vendor's own command`;
}

/**
 * The environment a Vertex AI page command needs, from the key file `OMEGA_VERTEX_CREDS` names:
 * the key's path and its project. The key's contents are read here and never printed.
 */
export async function vertexEnv(): Promise<{ env: Record<string, string> } | { skip: string }> {
  const skip = liveSkip();
  if (skip !== undefined) return { skip };
  const { resolveVertexCredentialsPath } = await import("@omega/core");
  const keyFile = resolveVertexCredentialsPath();
  if (keyFile === undefined) return { skip: "set OMEGA_VERTEX_CREDS to a service-account key file" };
  const { readFileSync } = await import("node:fs");
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? (JSON.parse(readFileSync(keyFile, "utf8")) as { project_id?: string }).project_id;
  if (project === undefined) return { skip: "set GOOGLE_CLOUD_PROJECT: the key file names no project_id" };
  return { env: { OMEGA_VERTEX_CREDS: keyFile, GOOGLE_CLOUD_PROJECT: project } };
}

/**
 * `runCommand` without blocking this process: use it when the command calls a server this test
 * process runs itself, which `spawnSync` would starve.
 */
export function runCommandAsync(command: string, args: readonly string[], options: { env?: Record<string, string>; timeoutMs?: number } = {}): Promise<CommandRun> {
  const env: Record<string, string | undefined> = { ...process.env, ...options.env };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: REPO_ROOT, env, timeout: options.timeoutMs ?? 180_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("close", (code) => {
      process.stdout.write(`$ ${[command, ...args].join(" ")}\n${stdout}`);
      if (code !== 0) process.stdout.write(`(exit ${String(code)})\n${stderr}`);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * The same provider under another id. A page's workflow names its agents' model as
 * `openai:gpt-4o-mini`; registering a real model under that id runs the page's own definitions on
 * it, unchanged. A live test that does this says which model really answered.
 */
export function aliasProvider(provider: import("@omega/core").ModelProvider, id: string): import("@omega/core").ModelProvider {
  const stream = provider.stream;
  return {
    id,
    supports: provider.supports,
    ...(provider.capabilities !== undefined ? { capabilities: provider.capabilities } : {}),
    ...(provider.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens } : {}),
    generate: (request) => provider.generate(request),
    ...(stream !== undefined ? { stream: (request: Parameters<NonNullable<typeof stream>>[0]) => stream.call(provider, request) } : {})
  };
}

/**
 * The OMEGA_MODEL_* variables that point a CLI's `--provider chat-completions` at a real model, and
 * a label for the recorded output. Default: the local Ollama model (no key, no cost). With
 * OMEGA_DOCS_LIVE_GATEWAY=vertex: Gemini 3.5 Flash through Vertex AI's OpenAI-compatible endpoint,
 * with a short-lived token minted from the OMEGA_VERTEX_CREDS key (never printed).
 */
export async function gatewayEnv(): Promise<{ env: Record<string, string>; label: string } | { skip: string }> {
  if (process.env.OMEGA_DOCS_LIVE_GATEWAY !== "vertex") {
    const skip = await ollamaSkip();
    if (skip !== undefined) return { skip };
    return { env: { OMEGA_MODEL_BASE_URL: OLLAMA_BASE_URL, OMEGA_MODEL: OLLAMA_MODEL, OMEGA_MODEL_API_KEY: "ollama" }, label: `${OLLAMA_MODEL} on Ollama` };
  }
  const vertex = await vertexEnv();
  if ("skip" in vertex) return vertex;
  const { readFileSync } = await import("node:fs");
  const { createServiceAccountTokenSource } = await import("@omega/core");
  const token = await createServiceAccountTokenSource(JSON.parse(readFileSync(vertex.env.OMEGA_VERTEX_CREDS!, "utf8")))();
  const base = `https://aiplatform.googleapis.com/v1/projects/${vertex.env.GOOGLE_CLOUD_PROJECT}/locations/global/endpoints/openapi`;
  return { env: { OMEGA_MODEL_BASE_URL: base, OMEGA_MODEL: "google/gemini-3.5-flash", OMEGA_MODEL_API_KEY: token }, label: "Gemini 3.5 Flash on Vertex AI" };
}
