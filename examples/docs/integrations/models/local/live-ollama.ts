// Plumbing for the *.live.test.ts files that run the docs' Ollama commands on a real `ollama serve`.
// A live test runs only when OMEGA_LIVE_OLLAMA=1 asks for it and the server has every model it needs,
// so the snippet runner (and a laptop that happens to run Ollama) stays on the stand-ins.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const OLLAMA_ROOT = process.env.OMEGA_TEST_OLLAMA_URL ?? "http://127.0.0.1:11434";
export const OLLAMA_MODEL = process.env.OMEGA_TEST_OLLAMA_MODEL ?? "qwen2.5:0.5b";
export const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
export const OMEGA_CLI = path.join(REPO, "packages", "cli", "dist", "index.js");

/** Why the test must skip, or false when Ollama is asked for, reachable and has `models` pulled. */
export async function ollamaSkip(models: readonly string[]): Promise<string | false> {
  if (process.env.OMEGA_LIVE_OLLAMA !== "1") return "set OMEGA_LIVE_OLLAMA=1 with `ollama serve` running to run";
  try {
    const response = await fetch(`${OLLAMA_ROOT}/api/tags`, { signal: AbortSignal.timeout(1500) });
    const body = (await response.json()) as { models?: { name: string }[] };
    const pulled = (body.models ?? []).map((model) => model.name);
    const missing = models.filter((name) => !pulled.includes(name) && !pulled.includes(`${name}:latest`));
    return missing.length === 0 ? false : `ollama pull ${missing.join(" ")} first`;
  } catch {
    return `no Ollama at ${OLLAMA_ROOT}`;
  }
}

/** Run the built `omega` CLI in a fresh home directory, as a reader would, with `env` added. */
export function omega(args: readonly string[], env: Record<string, string> = {}, home = mkdtempSync(path.join(tmpdir(), "omega-live-"))) {
  const run = spawnSync(process.execPath, [OMEGA_CLI, ...args], {
    cwd: home,
    encoding: "utf8",
    timeout: 180_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1", TERM: "dumb", ...env }
  });
  return { status: run.status ?? 1, stdout: run.stdout ?? "", stderr: run.stderr ?? "", home };
}
