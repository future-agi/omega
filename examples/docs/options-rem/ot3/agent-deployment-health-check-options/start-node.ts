// Starts the reference node (examples/multinode/node.mjs) on a free port with a SQLite lease file in
// `dir`, and waits for its OMEGA_NODE_READY line. Used by the probe's test and its output script.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const NODE_SCRIPT = fileURLToPath(new URL("../../../../multinode/node.mjs", import.meta.url));

export async function startNode(dir: string) {
  const child = spawn(process.execPath, [NODE_SCRIPT], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      NODE_NO_WARNINGS: "1",
      OMEGA_NODE_ID: "node-a",
      OMEGA_PORT: "0",
      OMEGA_LEASE_SQLITE: join(dir, "leases.sqlite"),
      OMEGA_STATE_DIR: join(dir, "state")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const url = await new Promise<string>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`node not ready:\n${out}`)), 20_000);
    child.stdout!.on("data", (chunk) => {
      out += chunk;
      const line = out.split("\n").find((candidate) => candidate.startsWith("OMEGA_NODE_READY "));
      if (line === undefined) return;
      clearTimeout(timer);
      const ready = JSON.parse(line.slice("OMEGA_NODE_READY ".length)) as { port: number };
      resolve(`http://127.0.0.1:${String(ready.port)}`);
    });
    child.on("exit", (code) => reject(new Error(`node exited ${code}:\n${out}`)));
  });
  const stop = async () => {
    const exited = new Promise((done) => child.on("exit", done));
    child.kill("SIGTERM");
    await exited;
  };
  return { url, stop };
}
