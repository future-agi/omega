/**
 * The machines of a `--local` run: one hub process and N worker processes on this computer, each restarted by a small
 * supervisor after a `kill -9`, as the supervisors on the proof's own VMs do. It shows that the hub and its workers
 * survive losing a process; it says nothing about losing a machine or a network.
 */
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const HUB = fileURLToPath(new URL("./local-hub.mjs", import.meta.url));
const CLI = fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Runs a command again whenever it ends, until `stop`. */
function supervise(args, env) {
  let child;
  let stopped = false;
  const start = () => {
    child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: "ignore" });
    child.once("exit", () => {
      if (!stopped) setTimeout(() => !stopped && start(), 1_000);
    });
  };
  start();
  return {
    pid: () => child.pid,
    kill: () => child.kill("SIGKILL"),
    stop: () => {
      stopped = true;
      child.kill("SIGKILL");
    },
  };
}

export async function localMachine({ workerCount, slots, operatorToken, swarmToken }) {
  const dir = await mkdtemp(join(tmpdir(), "omega-swarm-bench-"));
  const port = await freePort();
  const hubUrl = `http://127.0.0.1:${port}`;
  const quiet = { OMEGA_TELEMETRY: "0", DO_NOT_TRACK: "1" };
  const hub = supervise([HUB], {
    ...quiet,
    OMEGA_BENCH_HUB_PORT: String(port),
    OMEGA_BENCH_HUB_TOKEN: operatorToken,
    OMEGA_BENCH_HUB_STORE: join(dir, "runs.sqlite"),
  });
  const workers = new Map();
  return {
    hubUrl,
    workerIds: Array.from(
      { length: workerCount },
      (_, index) => `p2-worker-${String(index + 1).padStart(2, "0")}`,
    ),
    async startWorker(workerId) {
      workers.set(
        workerId,
        supervise(
          [
            CLI,
            "worker",
            "--swarm",
            hubUrl,
            "--swarm-id",
            "p2",
            "--slots",
            String(slots),
            "--labels",
            "pool=p2",
            "--fake-executor",
            "--watch",
            "--worker-id",
            workerId,
            "--json",
          ],
          { ...quiet, OMEGA_SWARM_TOKEN: swarmToken },
        ),
      );
    },
    killWorker: async (workerId) => void workers.get(workerId).kill(),
    killHub: async () => void hub.kill(),
    async hubRss() {
      const { stdout } = await promisify(execFile)("ps", ["-o", "rss=", "-p", String(hub.pid())]);
      return Number(stdout.trim()) * 1024;
    },
    async close() {
      for (const worker of workers.values()) worker.stop();
      hub.stop();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
