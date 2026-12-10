// The "Answer an approval over HTTP" page (deploy/answer-an-approval.md): a governed `omega init` project served with `omega serve` behind its
// access token, one run that waits at the project's Policy approval, then the page's two curl commands, run as
// written, list the run's pending approval and approve it. A second run shows what a rejection does.
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/connect-to-a-deployment/approval.ts
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { OMEGA_CLI } from "../omega-deploy/session.ts";

/** The page's commands, exactly as shown. */
export const LIST_COMMAND = `curl -s -H "Authorization: Bearer $TOKEN" "$URL/studio/v1/interrupts?runId=$RUN_ID"`;
export const APPROVE_COMMAND = `curl -s -X POST "$URL/studio/v1/interrupts/$INTERRUPT_ID/resolve" \\
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \\
  -H "Idempotency-Key: approve-$RUN_ID" -d '{"decision":"approve"}'`;

/** The page's setup commands: write the governed project, serve it behind a token file, start a run in the background. */
export const INIT_COMMAND = `omega init greeter --json > init.json`;
export const SERVE_COMMAND = `omega serve --project greeter --host 127.0.0.1 --port 8080 --token-file serve-token --create-token-file`;
export const START_COMMAND = `curl -s -X POST "$URL/studio/v1/runs" \\
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \\
  -H "Prefer: respond-async" -d '{"input":"Say hello to the reviewers."}'`;

type Json = Record<string, unknown>;

export interface ApprovalRun {
  /** The approval step `omega init --json` reports for the project it wrote. */
  readonly approvalNodeId: unknown;
  readonly listed: { readonly interrupts: readonly Json[] };
  /** The approve command's response, and the run once it has finished. */
  readonly approved: { readonly interrupt: Json; readonly receipt: Json; readonly run: Json };
  readonly approvedRun: Json;
  /** The rejection's HTTP status, and the run once it has finished. */
  readonly rejected: { readonly status: number; readonly run: Json };
  /** A reject without a reason: its HTTP status and error body; the approval stays pending. */
  readonly refused: { readonly status: number; readonly error: Json; readonly stillPending: boolean };
  /** The HTTP status of an approve answered the same way as the page's command (`POST .../resolve`). */
  readonly approveStatus: number;
  readonly serveLog: string;
}

function sh(command: string, env: NodeJS.ProcessEnv): Promise<{ readonly exit: number | null; readonly stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.on("error", reject);
    child.on("close", (exit) => resolve({ exit, stdout }));
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function main(): Promise<ApprovalRun> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-approval-docs-")));
  const project = join(root, "greeter");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
  const tokenFile = join(root, "serve-token");
  let token = "";
  let serve: ChildProcess | undefined;
  let serveLog = "";
  try {
    const init = await sh(`"${process.execPath}" "${OMEGA_CLI}" init "${project}" --json`, env); // INIT_COMMAND, with absolute paths
    if (init.exit !== 0) throw new Error(`omega init exited ${String(init.exit)}`);
    const approvalNodeId = (JSON.parse(init.stdout) as { workflowApproval?: { nodeId?: unknown } }).workflowApproval?.nodeId;
    const port = await freePort();
    serve = spawn(process.execPath, [OMEGA_CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
      "--store", join(root, "runs.sqlite"),
      "--token-file", tokenFile, "--create-token-file"], { // SERVE_COMMAND, with absolute paths
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    const url = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 300 && (await fetch(`${url}/health`).catch(() => undefined))?.status !== 200; attempt += 1) {
      if (serve.exitCode !== null) throw new Error(`omega serve exited: ${serveLog}`);
      await sleep(100);
    }
    token = readFileSync(tokenFile, "utf8").trim();
    const api = async (path: string, init: { readonly method?: string; readonly body?: string; readonly headers?: Record<string, string> } = {}) => {
      const response = await fetch(`${url}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });
      return { status: response.status, body: await response.json() as Json };
    };
    const runUntil = async (runId: string, done: (status: unknown) => boolean): Promise<Json> => {
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const run = (await api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).body;
        if (done(run.status)) return run;
        await sleep(100);
      }
      throw new Error(`run ${runId} did not settle: ${serveLog}`);
    };
    const finished = (status: unknown) => status === "succeeded" || status === "failed" || status === "cancelled";
    const waitingRun = async (input: string): Promise<string> => {
      const started = await sh(START_COMMAND.replace("Say hello to the reviewers.", input), { ...env, URL: url, TOKEN: token });
      const runId = String((JSON.parse(started.stdout) as Json).id);
      const run = await runUntil(runId, (status) => status === "waiting" || finished(status));
      if (run.status !== "waiting") throw new Error(`run ${runId} ended ${String(run.status)} before its approval: ${serveLog}`);
      return runId;
    };

    // The page's two commands, with the values they name.
    const runId = await waitingRun("Say hello to the reviewers.");
    const shellEnv = { ...env, URL: url, TOKEN: token, RUN_ID: runId };
    const listed = JSON.parse((await sh(LIST_COMMAND, shellEnv)).stdout) as ApprovalRun["listed"];
    const interruptId = String(listed.interrupts[0]?.id ?? "");
    const approved = JSON.parse((await sh(APPROVE_COMMAND, { ...shellEnv, INTERRUPT_ID: interruptId })).stdout) as ApprovalRun["approved"];
    const approvedRun = await runUntil(runId, finished);
    console.log(approvedRun.status);

    // A rejection fails the run: nothing after the approval runs.
    const second = await waitingRun("Say hello again.");
    const pending = (await api(`/studio/v1/interrupts?runId=${encodeURIComponent(second)}`)).body.interrupts as Json[];
    const resolvePath = `/studio/v1/interrupts/${encodeURIComponent(String(pending[0]?.id))}/resolve`;
    const refusedResponse = await api(resolvePath, { method: "POST", body: JSON.stringify({ decision: "reject" }) });
    const stillPending = ((await api(`/studio/v1/interrupts?runId=${encodeURIComponent(second)}`)).body.interrupts as Json[])[0]?.status === "pending";
    const rejected = await api(resolvePath, { method: "POST", body: JSON.stringify({ decision: "reject", reason: "Not today" }) });
    const rejectedRun = await runUntil(second, finished);

    // The HTTP status of an approve.
    const third = await waitingRun("Say hello once more.");
    const [thirdPending] = (await api(`/studio/v1/interrupts?runId=${encodeURIComponent(third)}`)).body.interrupts as Json[];
    const approveResponse = await api(`/studio/v1/interrupts/${encodeURIComponent(String(thirdPending?.id))}/resolve`, {
      method: "POST", body: JSON.stringify({ decision: "approve" })
    });
    console.log(`approve ${approveResponse.status}, reject without a reason ${refusedResponse.status} ${String((refusedResponse.body.error as Json | undefined)?.code)}`);
    return {
      approvalNodeId, listed, approved, approvedRun, rejected: { status: rejected.status, run: rejectedRun },
      refused: { status: refusedResponse.status, error: refusedResponse.body.error as Json, stillPending },
      approveStatus: approveResponse.status, serveLog
    };
  } finally {
    if (serve !== undefined && serve.exitCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 10_000);
      await exited;
      clearTimeout(kill);
    }
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
