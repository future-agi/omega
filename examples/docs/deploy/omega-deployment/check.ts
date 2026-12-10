// The examples of the `omega deployment` reference: `omega deployment check` against a health endpoint that answers
// 200 with {"status":"ok"} (ready), then one that answers 503 with {"status":"starting"} (not-ready). The endpoint is
// a stand-in on 127.0.0.1; the command runs through `sh -c` with HEALTH_URL set to its /health. From the repository
// root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> [ready|not-ready]
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The built CLI in this checkout: what the `omega` of the installation page runs. */
export const OMEGA_CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));

/** The command the page shows. */
export const COMMAND = `omega deployment check --endpoint "$HEALTH_URL" --id support-api --expected-body-contains '"status":"ok"'`;

/** What the endpoint answers in each case, and the exit code the check ends with. */
export const CASES = {
  ready: { status: 200, body: { status: "ok" }, exit: 0 },
  "not-ready": { status: 503, body: { status: "starting" }, exit: 1 }
} as const;

export type CaseName = keyof typeof CASES;

export interface CheckRun {
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The health endpoint's URL, which the output may name. */
  readonly healthUrl: string;
}

/** Run `omega <command>` through `sh -c` against a health endpoint answering `which`'s status and body. */
export async function runCheck(which: CaseName, command: string = COMMAND): Promise<CheckRun> {
  const answer = CASES[which];
  const server = createServer((request, response) => {
    const found = request.url === "/health";
    response.writeHead(found ? answer.status : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(found ? answer.body : { error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const healthUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
  const scratch = mkdtempSync(join(tmpdir(), "omega-deployment-check-"));
  const shim = join(scratch, "omega");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${OMEGA_CLI}" "$@"\n`);
  chmodSync(shim, 0o755);
  try {
    return await new Promise<CheckRun>((resolve, reject) => {
      const child = spawn("sh", ["-c", command], {
        cwd: scratch,
        env: {
          PATH: `${scratch}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HOME: scratch,
          HEALTH_URL: healthUrl,
          OMEGA_NO_UPDATE_CHECK: "1",
          NO_COLOR: "1",
          NODE_NO_WARNINGS: "1",
          ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (exit) => { resolve({ exit, stdout, stderr, healthUrl }); });
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function main(which = process.argv[2] ?? "ready"): Promise<string[]> {
  if (which !== "ready" && which !== "not-ready") throw new Error("Pass ready or not-ready.");
  const run = await runCheck(which);
  if (run.exit !== CASES[which].exit) throw new Error(`omega deployment check exited ${String(run.exit)}, not ${CASES[which].exit}: ${run.stderr}`);
  // The page shows the endpoint as $HEALTH_URL.
  const lines = `${run.stdout}${run.stderr}`.split(run.healthUrl).join("$HEALTH_URL").replace(/\n+$/, "").split("\n");
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
