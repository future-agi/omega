// The command behind "Check that it works" on the connect page, and the plumbing of its tests. It runs the page's
// deploy command against the stand-in control plane of ../omega-deploy/stub-control-plane.ts, which hands out an
// access token that `omega deploy` saves. The stand-in reports a URL that nothing serves, so this serves the same
// project with `omega serve` on 127.0.0.1, given that token's sha256 digest as `omega deploy` gives a deployment's
// container, and writes that URL into the JSON the deploy command saved. Then it runs the page's code (call.ts),
// with the calling agent's model answered from recorded responses. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
// prints what the page's code prints.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type RecordedRequest, type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { CONTROL_PLANE, OMEGA_CLI, PROJECT, SHOWN_HOME } from "../omega-deploy/session.ts";
import { startStubControlPlane, WORKSPACE_TOKEN } from "../omega-deploy/stub-control-plane.ts";
import { main as task } from "./call.ts";

/** The page's deploy command: it saves what `omega deploy --json` prints. */
export const DEPLOY_COMMAND = `omega deploy --control-plane ${CONTROL_PLANE} --token-file ~/deploy-token \\\n  --json > ~/support-bot.json`;
/** The question the page's code asks, directly and through the calling agent. */
export const QUESTION = "Where is order 7?";
/** What support-bot, on the echo model, answers. */
export const ANSWER = `Echo: ${QUESTION}`;
/** The calling agent's reply, from its recorded second turn. */
export const TRIAGE_REPLY = `Support says: ${ANSWER}`;

/** The calling agent's two turns: call support_agent, then answer from what it returned. */
export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "support_agent", arguments: { input: QUESTION } }]
    }, { tools: ["support_agent"], userIncludes: [QUESTION] }),
    replyExchange(MODELS.openai, { id: "02", text: TRIAGE_REPLY }, { toolResultIncludes: [ANSWER] })
  ]
};

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

export interface CheckRun {
  /** The deploy command, as it ran against the stand-in. */
  readonly deploy: { readonly exit: number | null; readonly stderr: string };
  /** What the deploy command saved, as the page shows it (the scratch HOME as /home/me). */
  readonly saved: { readonly url: string; readonly tokenFile: string } & Readonly<Record<string, unknown>>;
  /** The access token the saved file names, and its mode. */
  readonly token: { readonly value: string; readonly mode: number };
  /** The page's code's result. */
  readonly result: Awaited<ReturnType<typeof task>>;
  /** The calling agent's model requests, as the replay recorded them. */
  readonly requests: readonly RecordedRequest[];
  /** What `omega serve` printed. */
  readonly serveLog: string;
}

function sh(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ exit: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 60_000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (exit) => { clearTimeout(timer); resolve({ exit, stdout, stderr }); });
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Deploy through the stand-in, serve the project behind the saved token, and run the page's code against it. */
export async function runCheck(): Promise<CheckRun> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-connect-docs-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const project = join(home, "support-bot");
  mkdirSync(home);
  mkdirSync(bin);
  cpSync(PROJECT, project, { recursive: true });
  writeFileSync(join(home, "deploy-token"), `${WORKSPACE_TOKEN}\n`, { mode: 0o600 });
  const shim = join(bin, "omega");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${OMEGA_CLI}" "$@"\n`);
  chmodSync(shim, 0o755);
  const base: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: home,
    TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  const stub = await startStubControlPlane();
  let serve: ChildProcess | undefined;
  let serveLog = "";
  try {
    const deploy = await sh(DEPLOY_COMMAND.split(CONTROL_PLANE).join(stub.url), project, base);
    if (deploy.exit !== 0) throw new Error(`The deploy command exited ${String(deploy.exit)}: ${deploy.stderr}`);
    const file = join(home, "support-bot.json");
    const deployed = JSON.parse(readFileSync(file, "utf8")) as { url: string; tokenFile: string } & Record<string, unknown>;
    const value = readFileSync(deployed.tokenFile, "utf8").trim();
    const { mode } = statSync(deployed.tokenFile);
    // The project the control plane would run, served here with the token's digest, as its container gets it.
    const port = await freePort();
    serve = spawn(process.execPath, [OMEGA_CLI, "serve", "--project", PROJECT, "--host", "127.0.0.1", "--port", String(port),
      "--store", join(root, "runs.sqlite")], {
      cwd: REPO,
      env: { ...base, OMEGA_SERVE_TOKEN: `sha256:${createHash("sha256").update(value).digest("hex")}` },
      stdio: ["ignore", "pipe", "pipe"]
    });
    serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 300 && serve.exitCode === null; attempt += 1) {
      if ((await fetch(`${url}/health`).catch(() => undefined))?.status === 200) { ready = true; break; }
      await sleep(100);
    }
    if (!ready) throw new Error(`omega serve did not answer /health: ${serveLog}`);
    writeFileSync(file, `${JSON.stringify({ ...deployed, url }, null, 2)}\n`);
    const { result, requests } = await withReplay(fixture, () => task(file));
    const shown = JSON.parse(JSON.stringify(deployed).split(home).join(SHOWN_HOME)) as CheckRun["saved"];
    return { deploy: { exit: deploy.exit, stderr: deploy.stderr }, saved: shown, token: { value, mode: mode & 0o777 }, result, requests, serveLog };
  } finally {
    if (serve !== undefined && serve.exitCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 10_000);
      await exited;
      clearTimeout(kill);
    }
    await stub.close();
    rmSync(root, { recursive: true, force: true });
  }
}

export async function main(): Promise<CheckRun> {
  return runCheck();
}

if (process.argv[1] === import.meta.filename) await main();
