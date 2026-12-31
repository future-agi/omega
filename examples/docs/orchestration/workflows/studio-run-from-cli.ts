// "Run it in Studio" on the workflows page: a run started in `omega dev` is kept in the dev store
// `.omega/studio/studio.sqlite`, and `omega workflow list` and `omega workflow get` read it with `--run-store`. The
// plain commands read `.omega/workflow-runs.json` instead, which an `omega dev` run does not write. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/workflows/studio-run-from-cli.ts
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const MODULE = fileURLToPath(new URL("./tool-interrupt-studio.ts", import.meta.url));
export const DEV_STORE = ".omega/studio/studio.sqlite";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function main() {
  // Under the repository's ignored .omega/ tree, so the module's `@omega/core` import resolves.
  const scratch = join(REPO, ".omega", "docs-studio-cli");
  mkdirSync(scratch, { recursive: true });
  const project = realpathSync(mkdtempSync(join(scratch, "project-")));
  copyFileSync(MODULE, join(project, "refund-flow.ts"));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: project, TMPDIR: project,
    OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
  const omega = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: project, env, encoding: "utf8" });
  let dev: ChildProcess | undefined;
  let log = "";
  try {
    const port = await freePort();
    dev = spawn(process.execPath, [CLI, "dev", "--workflow", "./refund-flow.ts", "--no-open", "--port", String(port)],
      { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    dev.stdout?.setEncoding("utf8").on("data", (chunk: string) => { log += chunk; });
    dev.stderr?.setEncoding("utf8").on("data", (chunk: string) => { log += chunk; });
    for (let attempt = 0; attempt < 300 && !log.includes("Runs are kept in"); attempt += 1) {
      if (dev.exitCode !== null) throw new Error(`omega dev exited: ${log}`);
      await sleep(100);
    }
    const token = readFileSync(join(project, ".omega", "studio.key"), "utf8").trim(); // the listing shows #t=<key>
    const url = `http://127.0.0.1:${port}`;
    const api = async (path: string, init: RequestInit = {}) => (await fetch(`${url}${path}`, {
      ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers }
    })).json() as Promise<{ id: string; status: string }>;
    // What Run does in Studio: start the entry with an input, and wait for the refund question.
    const started = await api("/studio/v1/runs", { method: "POST", headers: { prefer: "respond-async" },
      body: JSON.stringify({ entry: "refund-with-a-check", input: { order: "A-1042" } }) });
    for (let attempt = 0; attempt < 300 && (await api(`/studio/v1/runs/${started.id}`)).status !== "waiting"; attempt += 1) await sleep(100);

    const plain = omega("workflow", "list").stdout;
    const list = omega("workflow", "list", "--run-store", DEV_STORE).stdout;
    const get = omega("workflow", "get", started.id, "--run-store", DEV_STORE).stdout;
    const show = (text: string) => text.split(started.id).join("<run id>").replace(/journal-claim_[0-9a-f-]+/g, "<journal claim id>").trim();
    for (const [command, text] of [["omega workflow list", plain], [`omega workflow list --run-store ${DEV_STORE}`, list],
      [`omega workflow get <run id> --run-store ${DEV_STORE}`, get]] as const) {
      console.log(`$ ${command}`);
      console.log(show(text).split("\n").filter((line) => !line.startsWith("Trace:")).join("\n"));
    }
    return { plain, list, get, runId: started.id };
  } finally {
    if (dev !== undefined && dev.exitCode === null) {
      const exited = once(dev, "exit");
      dev.kill("SIGTERM");
      const kill = setTimeout(() => { dev?.kill("SIGKILL"); }, 10_000);
      await exited;
      clearTimeout(kill);
    }
    rmSync(project, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
