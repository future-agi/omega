// `omega deployment check` against a stand-in health endpoint: once healthy, once failing. The CLI
// runs as a child process, so the endpoint in this process can answer it.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));

function omega(args: readonly string[]): Promise<{ status: number | null; stdout: string }> {
  const env: Record<string, string> = { OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
  for (const key of ["PATH", "HOME", "TMPDIR"]) if (process.env[key]) env[key] = process.env[key]!;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout }));
  });
}

export async function main() {
  let healthy = true;
  const server = createServer((_request, response) => {
    response.writeHead(healthy ? 200 : 503, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: healthy ? "ok" : "degraded" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
  const check = ["deployment", "check", "--endpoint", endpoint, "--expected-status", "200"];
  try {
    const runs = [];
    for (const state of ["healthy", "failing"] as const) {
      healthy = state === "healthy";
      const run = await omega([...check, "--id", "support-api"]);
      console.log(`${state}: ${run.stdout.trim()} (exit ${run.status})`);
      runs.push(run);
    }
    return runs;
  } finally {
    server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
