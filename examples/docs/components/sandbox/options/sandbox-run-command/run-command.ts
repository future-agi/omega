// SandboxRunCommand: what one `sandbox.run(...)` call can pass besides the program and its
// arguments. Standard input, extra variables, live output and cancellation, on a LocalSandbox.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

const node = (code: string) => ({ command: "node", args: ["-e", code] });

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-run-"));
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false, env: { TIER: "policy" } });
  try {
    const piped = await sandbox.run({
      ...node("process.stdin.pipe(process.stdout)"),
      stdin: "order A-1042" // (1)
    });
    const tier = await sandbox.run({
      ...node("console.log(process.env.TIER)"),
      env: { TIER: "command" } // (2)
    });

    const events: string[] = [];
    const streamed = await sandbox.run({
      ...node("console.log('step 1'); setTimeout(() => console.error('step 2'), 300)"),
      onStdoutChunk: (chunk) => { events.push(`stdout: ${chunk.trim()}`); }, // (3)
      onStderrChunk: (chunk) => { events.push(`stderr: ${chunk.trim()}`); }
    });
    events.push(`result: exit ${streamed.exitCode}`);

    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 200);
    const stopped = await sandbox.run({
      ...node("setTimeout(() => {}, 10000)"),
      signal: cancel.signal // (4)
    });

    const lines = [
      `stdin:     ${piped.stdout}`,
      `env:       ${tier.stdout.trim()}`,
      ...events.map((event) => `live:      ${event}`),
      `cancelled: exit ${stopped.exitCode}, cancelled=${stopped.cancelled}, timedOut=${stopped.timedOut}`
    ];
    for (const line of lines) console.log(line);
    return { piped, tier, streamed, events, stopped };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
