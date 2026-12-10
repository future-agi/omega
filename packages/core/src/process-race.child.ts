import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Test helper: runs N real OS processes (tsx against this source) that all reach a gate file and are
 * released together, so a store's cross-process lock is what decides the outcome, not an in-process
 * queue. The body runs as an ES module with `gate()` (resolves once released), the env var
 * OMEGA_RACE_INDEX and anything in `env`; whatever it writes to stdout is returned per process.
 */
export async function raceProcesses(options: {
  count: number;
  body: string;
  env: Record<string, string>;
  setup?: (dir: string) => Promise<void>;
}): Promise<{ dir: string; outputs: string[]; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-process-race-"));
  const gatePath = path.join(dir, "go");
  const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const srcDir = path.dirname(fileURLToPath(import.meta.url));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await options.setup?.(dir);
    const script = `
      import { existsSync } from "node:fs";
      const gate = async () => { process.stdout.write("READY\\n"); while (!existsSync(process.env.OMEGA_RACE_GATE)) await new Promise((r) => setTimeout(r, 2)); };
      ${options.body}
    `;
    const children = Array.from({ length: options.count }, (_, index) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd,
        env: { ...process.env, ...options.env, OMEGA_RACE_GATE: gatePath, OMEGA_RACE_INDEX: String(index), OMEGA_RACE_DIR: dir, OMEGA_RACE_SRC: srcDir },
        stdio: ["ignore", "pipe", "pipe"]
      });
      const io = { out: "", err: "" };
      child.stdout.on("data", (c) => { io.out += String(c); });
      child.stderr.on("data", (c) => { io.err += String(c); });
      const exited = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1)));
      return { child, io, exited };
    });
    const readyBy = Date.now() + 90_000;
    while (!children.every(({ io }) => io.out.includes("READY"))) {
      if (Date.now() > readyBy || children.some(({ child }) => child.exitCode !== null)) {
        children.forEach(({ child }) => child.kill("SIGKILL"));
        throw new Error(`processes never reached the gate: ${JSON.stringify(children.map(({ io }) => io.err))}`);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    await writeFile(gatePath, "go\n");
    const codes = await Promise.all(children.map(({ exited }) => exited));
    if (codes.some((c) => c !== 0)) {
      throw new Error(`a racing process failed: ${JSON.stringify(children.map(({ io }, i) => ({ code: codes[i], err: io.err.slice(0, 600) })))}`);
    }
    return { dir, outputs: children.map(({ io }) => io.out.replace("READY\n", "")), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
