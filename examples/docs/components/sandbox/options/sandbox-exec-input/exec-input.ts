// SandboxExecInput: one command request to a harness sandbox provider. The provider contract is the
// same for the local and the container provider; this uses the local one.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSandboxProvider } from "@omega/core";

const PRINT = "console.log(process.env.GREETING, process.env.DEMO_TOKEN, process.env.OTHER ?? '-')";
const SLEEP = ["-e", "setTimeout(() => {}, 5000)"];

export async function main() {
  process.env.DEMO_TOKEN = "demo-token"; // host variables
  process.env.OTHER = "not-forwarded";
  const baseDir = await mkdtemp(join(tmpdir(), "omega-provider-"));
  const provider = createLocalSandboxProvider({ baseDir });
  const workspace = await provider.createWorkspace({ files: { "src/input.txt": "hello" } });
  try {
    const env = await provider.exec(workspace, {
      command: "node",
      args: ["-e", PRINT],
      env: { GREETING: "hi" }, // (1)
      envPassthrough: ["DEMO_TOKEN"] // (2)
    });
    const stdin = await provider.exec(workspace, {
      command: "node",
      args: ["-e", "process.stdin.pipe(process.stdout)"],
      stdin: "piped in" // (3)
    });
    const cwd = await provider.exec(workspace, { command: "ls", cwd: "src" }); // (4)
    const capped = await provider.exec(workspace, {
      command: "node",
      args: ["-e", "console.log('x'.repeat(100))"],
      maxOutputBytes: 10 // (5)
    });
    const timeout = await provider.exec(workspace, {
      command: "node",
      args: SLEEP,
      timeoutMs: 200 // (6)
    });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 200);
    const cancelled = await provider.exec(workspace, {
      command: "node",
      args: SLEEP,
      signal: cancel.signal // (7)
    });
    const results = { env, stdin, cwd, capped, timeout, cancelled };
    for (const [name, r] of Object.entries(results)) {
      console.log(`${name.padEnd(9)} stdout=${JSON.stringify(r.stdout.trim())}`
        + ` truncated=${r.truncated} timedOut=${r.timedOut} cancelled=${r.cancelled ?? false}`);
    }
    return results;
  } finally {
    await provider.destroyWorkspace(workspace);
    await rm(baseDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
