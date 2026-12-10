// The killed-worker steps on the durable-runs page, run in a temp directory. Worker A is killed with
// SIGKILL while its model call is in flight. A plain `omega worker` drains nothing and prints the run
// left `running`, the time since its last heartbeat, and the command that takes it over. Once that
// wait has passed, the printed command drains the run. Keyless: the model is a local fake
// OpenAI-compatible server whose first reply does not come. Prints each command and its stdout, with
// the run id, the worker's process id, the fake server's port and the seconds replaced by placeholders. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFakeOpenAIServer } from "@omega/core/testing";

const CLI = resolve("packages/cli/dist/index.js");
const SPEC = { id: "refund-agent", name: "Refund agent", instructions: "Decide the refund in one sentence.", model: "support-model" };

const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg}"`);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function start(dir: string, args: readonly string[]) {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((finish) =>
    child.on("close", (status, signal) => finish({ status, signal, stdout, stderr })));
  return { child, done };
}

export async function main(): Promise<{ lines: string[]; modelRequests: number; finalStatus: number | null }> {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-killed-worker-"));
  const server = await startFakeOpenAIServer({ turns: [() => new Promise(() => {}), { content: "Approve the refund: order 88 was charged twice." }] });
  const lines: string[] = [];
  const mask = (text: string) => text.trim()
    .replace(/durable_run_[0-9a-f-]{36}/g, "<run-1>")
    .replace(/omega-worker-\d+/g, "omega-worker-<pid>")
    .replaceAll(server.baseUrl, "http://127.0.0.1:<port>/v1")
    .replace(/heartbeat was \d+ s ago/g, "heartbeat was <n> s ago")
    .replace(/run this in \d+ s/g, "run this in <n> s");
  const show = (args: readonly string[], printed: string, status: string) =>
    lines.push(`$ omega ${mask(args.map(quote).join(" "))}`, ...(printed.trim() ? [mask(printed)] : []), status, "");
  const provider = ["--provider", "chat-completions", "--provider-id", "support-model", "--base-url", server.baseUrl, "--model", "fake-model"];
  try {
    writeFileSync(join(dir, "refund.agent.json"), `${JSON.stringify(SPEC, null, 2)}\n`);
    const queue = ["run", "--spec", "refund.agent.json", "--input", "Refund order 88.", "--durable", "--queued", "--run-store", "runs.sqlite"];
    const queued = await start(dir, queue).done;
    if (queued.status !== 0) throw new Error(`omega run --queued exited ${queued.status}: ${queued.stderr}`);
    show(queue, queued.stdout, `(exit ${queued.status})`);

    const workerA = ["worker", "--run-store", "runs.sqlite", ...provider, "--worker-id", "worker-a"];
    const a = start(dir, workerA);
    // Kill worker A once its model call is in flight; stop with its output if it exits first or takes over 30 s.
    let exited: Awaited<typeof a.done> | undefined;
    a.done.then((result) => { exited = result; }, () => undefined);
    for (const startedAt = Date.now(); server.requests.length === 0; await sleep(25)) {
      if (exited !== undefined) throw new Error(`worker A exited ${exited.status} before calling the model: ${exited.stdout}${exited.stderr}`);
      if (Date.now() - startedAt > 30_000) {
        a.child.kill("SIGKILL");
        throw new Error("worker A did not call the model within 30 s");
      }
    }
    a.child.kill("SIGKILL");
    const killed = await a.done;
    show(workerA, killed.stdout, `(killed with ${killed.signal})`);

    const plain = ["worker", "--run-store", "runs.sqlite", ...provider];
    const idle = await start(dir, plain).done;
    show(plain, idle.stdout, `(exit ${idle.status})`);

    // The receipt says how long to wait; then its command takes the run over.
    const wait = /run this in (\d+) s to take it over: omega (.+)$/m.exec(idle.stdout);
    if (wait === null) throw new Error(`The idle worker printed no takeover command:\n${idle.stdout}`);
    await sleep((Number(wait[1]) + 1) * 1000);
    const takeover = wait[2]!.split(" ");
    const drained = await start(dir, takeover).done;
    show(takeover, drained.stdout, `(exit ${drained.status})`);
    return { lines: lines.slice(0, -1), modelRequests: server.requests.length, finalStatus: drained.status };
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).lines.join("\n"));
