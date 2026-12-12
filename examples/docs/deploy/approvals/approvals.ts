// The "Approvals" reference page (deploy/approvals.md): a governed `omega init` project served with `omega serve` behind its
// access token, then the page's commands, run as written: the approvals routes list, read and decide the run's workflow
// approval with `curl`, and `omega approvals list|get|decide` does the same from the CLI. Keyless: the project runs on its
// echo model.
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/approvals/approvals.ts
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** The built CLI the page's `omega` commands run. */
export const OMEGA_CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));

/** The page's setup commands: write the governed project, serve it behind a token file, start a run in the background. */
export const INIT_COMMAND = `omega init greeter --json > init.json`;
export const SERVE_COMMAND = `omega serve --project greeter --host 127.0.0.1 --port 8080 --token-file serve-token --create-token-file`;
export const START_COMMAND = `curl -s -X POST "$URL/studio/v1/runs" \\
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \\
  -H "Prefer: respond-async" -d '{"input":"Say hello to the reviewers."}'`;

/** The page's approvals commands, exactly as shown. */
export const LIST_COMMAND = `curl -s -H "Authorization: Bearer $TOKEN" "$URL/studio/v1/approvals?runId=$RUN_ID"`;
export const GET_COMMAND = `curl -s -H "Authorization: Bearer $TOKEN" "$URL/studio/v1/approvals/$APPROVAL_ID"`;
export const APPROVE_COMMAND = `curl -s -X POST "$URL/studio/v1/approvals/$APPROVAL_ID/decide" \\
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \\
  -H "Idempotency-Key: approve-$APPROVAL_ID" -d '{"decision":"approve"}'`;
export const DENY_COMMAND = `curl -s -X POST "$URL/studio/v1/approvals/$APPROVAL_ID/decide" \\
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \\
  -d '{"decision":"deny","reason":"Wrong customer"}'`;
export const CLI_LIST_COMMAND = `omega approvals list --server "$URL" --token-file serve-token`;
export const CLI_GET_COMMAND = `omega approvals get "$APPROVAL_ID" --server "$URL" --token-file serve-token`;
export const CLI_DENY_COMMAND = `omega approvals decide "$APPROVAL_ID" --deny --reason "Wrong customer" --server "$URL" --token-file serve-token`;

type Json = Record<string, unknown>;

export interface HttpAnswer { readonly status: number; readonly body: Json }
export interface ShellAnswer { readonly exit: number | null; readonly stdout: string; readonly stderr: string }

export interface ApprovalsRun {
  /** The approval step `omega init --json` reports for the project it wrote. */
  readonly approvalNodeId: unknown;
  /** The page's list and get commands, against the first run's pending approval. */
  readonly listed: Json;
  readonly got: Json;
  /** A deny without a reason: refused, and the approval stays pending. */
  readonly denyWithoutReason: HttpAnswer;
  readonly stillPending: boolean;
  /** The page's approve command; the same command once more; a different decision after it; the run once it has finished. */
  readonly approved: Json;
  readonly approvedAgain: Json;
  readonly approvedThenDenied: HttpAnswer;
  readonly approvedRun: Json;
  /** A decide without its decision, and a get of an id that does not exist. */
  readonly badBody: HttpAnswer;
  readonly unknown: HttpAnswer;
  /** The page's curl deny on a second run, and that run once it has finished. */
  readonly denied: Json;
  readonly deniedRun: Json;
  /** The page's `omega approvals` commands on a third run, and that run once it has finished. */
  readonly cliList: ShellAnswer;
  readonly cliGet: ShellAnswer;
  readonly cliDeny: ShellAnswer;
  readonly cliDeniedRun: Json;
  /** What `GET /studio/v1/approvals/stream` sent while the third run reached its approval. */
  readonly streamed: string;
  readonly serveLog: string;
}

/** A served `omega init` project and the helpers the examples drive it with. */
export interface Served {
  readonly root: string;
  readonly url: string;
  readonly token: string;
  readonly approvalNodeId: unknown;
  /** The environment the page's commands run with: `omega` on PATH, `URL` and `TOKEN` set. */
  readonly env: NodeJS.ProcessEnv;
  api(path: string, init?: { readonly method?: string; readonly body?: string; readonly headers?: Record<string, string> }): Promise<HttpAnswer>;
  /** Run a page command in the project's parent directory (where `serve-token` is). */
  sh(command: string, extra?: NodeJS.ProcessEnv): Promise<ShellAnswer>;
  /** Start a run in the background and wait for it to reach its approval; answers the run id. */
  waitingRun(input: string): Promise<string>;
  finishedRun(runId: string): Promise<Json>;
  log(): string;
  stop(): Promise<void>;
}

function shell(command: string, env: NodeJS.ProcessEnv, cwd: string): Promise<ShellAnswer> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (exit) => resolve({ exit, stdout, stderr }));
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * Write a governed project with `omega init`, let `prepare` change it, and serve it behind a token file. The caller
 * stops it with `stop()`, which also removes the scratch directory.
 */
export async function serveProject(prepare?: (project: string) => void): Promise<Served> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-approvals-docs-")));
  const bin = join(root, "bin");
  const home = join(root, "home");
  mkdirSync(bin);
  mkdirSync(home);
  const shim = join(bin, "omega");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${OMEGA_CLI}" "$@"\n`);
  chmodSync(shim, 0o755);
  const project = join(root, "greeter");
  const base: NodeJS.ProcessEnv = { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: home, TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
  let serve: ChildProcess | undefined;
  let serveLog = "";
  const stop = async () => {
    if (serve !== undefined && serve.exitCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 10_000);
      await exited;
      clearTimeout(kill);
    }
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const init = await shell(INIT_COMMAND, base, root);
    if (init.exit !== 0) throw new Error(`omega init exited ${String(init.exit)}: ${init.stderr}`);
    const approvalNodeId = (JSON.parse(readFileSync(join(root, "init.json"), "utf8")) as { workflowApproval?: { nodeId?: unknown } }).workflowApproval?.nodeId;
    prepare?.(project);
    const port = await freePort();
    // SERVE_COMMAND, on a free port and with its run store in the scratch directory.
    serve = spawn(process.execPath, [OMEGA_CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
      "--store", join(root, "runs.sqlite"), "--token-file", join(root, "serve-token"), "--create-token-file"], {
      cwd: root, env: base, stdio: ["ignore", "pipe", "pipe"]
    });
    serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    const url = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 300 && (await fetch(`${url}/health`).catch(() => undefined))?.status !== 200; attempt += 1) {
      if (serve.exitCode !== null) throw new Error(`omega serve exited: ${serveLog}`);
      await sleep(100);
    }
    const token = readFileSync(join(root, "serve-token"), "utf8").trim();
    const env: NodeJS.ProcessEnv = { ...base, URL: url, TOKEN: token };
    const api: Served["api"] = async (path, init = {}) => {
      const response = await fetch(`${url}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });
      return { status: response.status, body: await response.json() as Json };
    };
    const finished = (status: unknown) => status === "succeeded" || status === "failed" || status === "cancelled";
    const runUntil = async (runId: string, done: (status: unknown) => boolean): Promise<Json> => {
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const run = (await api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).body;
        if (done(run.status)) return run;
        await sleep(100);
      }
      throw new Error(`run ${runId} did not settle: ${serveLog}`);
    };
    return {
      root, url, token, approvalNodeId, env, api,
      sh: (command, extra = {}) => shell(command, { ...env, ...extra }, root),
      async waitingRun(input) {
        const started = await shell(START_COMMAND.replace("Say hello to the reviewers.", input), env, root);
        const runId = String((JSON.parse(started.stdout) as Json).id);
        const run = await runUntil(runId, (status) => status === "waiting" || finished(status));
        if (run.status !== "waiting") throw new Error(`run ${runId} ended ${String(run.status)} before its approval: ${serveLog}`);
        return runId;
      },
      finishedRun: (runId) => runUntil(runId, finished),
      log: () => serveLog,
      stop
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The pending approval of a run, through the approvals list. */
async function pendingApproval(served: Served, runId: string): Promise<Json> {
  const listed = (await served.api(`/studio/v1/approvals?runId=${encodeURIComponent(runId)}`)).body;
  const [approval] = (listed.approvals ?? []) as Json[];
  if (approval === undefined) throw new Error(`run ${runId} lists no approval: ${JSON.stringify(listed)}`);
  return approval;
}

/** Read `GET /studio/v1/approvals/stream` till `stopAt` matches what it sent, or `ms` pass. */
async function readStream(served: Served, stopAt: RegExp, ms: number): Promise<{ readonly text: Promise<string>; readonly stop: () => void }> {
  const controller = new AbortController();
  const response = await fetch(`${served.url}/studio/v1/approvals/stream`, {
    headers: { authorization: `Bearer ${served.token}`, accept: "text/event-stream" }, signal: controller.signal
  });
  const text = (async () => {
    let seen = `HTTP ${response.status} ${response.headers.get("content-type") ?? ""}\n`;
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      const decoder = new TextDecoder();
      const reader = response.body?.getReader();
      for (let part = await reader?.read(); part !== undefined && !part.done; part = await reader?.read()) {
        seen += decoder.decode(part.value, { stream: true }); if (stopAt.test(seen)) break;
      }
    } catch { /* aborted at the deadline */ } finally {
      clearTimeout(timer);
      controller.abort();
    }
    return seen;
  })();
  return { text, stop: () => controller.abort() };
}

export async function main(): Promise<ApprovalsRun> {
  const served = await serveProject();
  try {
    // The page's list and get commands, with the values they name.
    const runId = await served.waitingRun("Say hello to the reviewers.");
    const listed = JSON.parse((await served.sh(LIST_COMMAND, { RUN_ID: runId })).stdout) as Json;
    const approvalId = String(((listed.approvals ?? []) as Json[])[0]?.id ?? "");
    const shellEnv = { RUN_ID: runId, APPROVAL_ID: approvalId };
    const got = JSON.parse((await served.sh(GET_COMMAND, shellEnv)).stdout) as Json;
    const decidePath = `/studio/v1/approvals/${encodeURIComponent(approvalId)}/decide`;

    // A deny needs a reason; without one the approval stays pending.
    const denyWithoutReason = await served.api(decidePath, { method: "POST", body: JSON.stringify({ decision: "deny" }) });
    const stillPending = (await served.api(`/studio/v1/approvals/${encodeURIComponent(approvalId)}`)).body.status === "pending";
    const badBody = await served.api(decidePath, { method: "POST", body: JSON.stringify({ reason: "no decision" }) });
    const unknown = await served.api("/studio/v1/approvals/no-such-approval");

    // The page's approve command, the same decision again, then a different one.
    const approved = JSON.parse((await served.sh(APPROVE_COMMAND, shellEnv)).stdout) as Json;
    const approvedAgain = (await served.api(decidePath, { method: "POST", body: JSON.stringify({ decision: "approve" }) })).body;
    const approvedThenDenied = await served.api(decidePath, { method: "POST", body: JSON.stringify({ decision: "deny", reason: "Too late" }) });
    const approvedRun = await served.finishedRun(runId);
    console.log(`approve: run ${String(approvedRun.status)}`);

    // The page's curl deny: the init project's approval is required, so a deny stops the run (onDeny stop_run).
    const second = await served.waitingRun("Say hello again.");
    const secondId = String((await pendingApproval(served, second)).id);
    const denied = JSON.parse((await served.sh(DENY_COMMAND, { APPROVAL_ID: secondId })).stdout) as Json;
    const deniedRun = await served.finishedRun(second);
    console.log(`deny: run ${String(deniedRun.status)}`);

    // The page's `omega approvals` commands, while the stream reports the third run's approval.
    const stream = await readStream(served, /approval\.requested[\s\S]*\n\n/, 30_000);
    const third = await served.waitingRun("Say hello once more.");
    const thirdId = String((await pendingApproval(served, third)).id);
    const streamed = await stream.text;
    const cliList = await served.sh(CLI_LIST_COMMAND);
    const cliGet = await served.sh(CLI_GET_COMMAND, { APPROVAL_ID: thirdId });
    const cliDeny = await served.sh(CLI_DENY_COMMAND, { APPROVAL_ID: thirdId });
    const cliDeniedRun = await served.finishedRun(third);
    console.log(cliDeny.stdout.trimEnd());
    return {
      approvalNodeId: served.approvalNodeId, listed, got, denyWithoutReason, stillPending, approved, approvedAgain, approvedThenDenied,
      approvedRun, badBody, unknown, denied, deniedRun, cliList, cliGet, cliDeny, cliDeniedRun, streamed, serveLog: served.log()
    };
  } finally {
    await served.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main();
