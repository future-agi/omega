// The commands of the deploy quickstart and the `omega deploy` reference, run the way a reader runs them: each one
// through `sh -c`, in a copy of support-bot/ under a scratch HOME, with an `omega` on PATH, against the stand-in
// control plane of stub-control-plane.ts. The pages show the control plane as https://deploy.example.com; each
// command runs with that URL replaced by the stand-in's loopback URL. The stand-in also answers the deployment's own
// URL, a loopback one, where rotate-token reads the crons. What a command printed is shown as a reader would see it:
// the stand-in's URL, the deployment's URL, the token directory's host key and the scratch HOME become
// https://deploy.example.com, https://support-bot--<id>.deploy.example.com, its own host key and /home/me.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <step>
// prints what one step printed, its standard output and then its standard error.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startStubControlPlane, WORKSPACE_TOKEN, type StubControlPlane, type StubExchange } from "./stub-control-plane.ts";

/** The control plane the pages show. */
export const CONTROL_PLANE = "https://deploy.example.com";
/** The HOME the pages show. */
export const SHOWN_HOME = "/home/me";
/** The built CLI in this checkout: what the `omega` of the installation page runs. */
export const OMEGA_CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));
/** The project the commands deploy. */
export const PROJECT = fileURLToPath(new URL("./support-bot/", import.meta.url));

export interface Step {
  readonly id: string;
  /** The command exactly as a page shows it. */
  readonly command: string;
  /** The exit code it must end with. */
  readonly exit: number;
  /** More environment for this command. */
  readonly env?: Readonly<Record<string, string>>;
  /** Changes the control plane makes before the command runs. */
  readonly before?: (stub: StubControlPlane) => void;
}

const manage = (verb: string, rest = "") =>
  `omega deploy ${verb} --control-plane ${CONTROL_PLANE} \\\n  --token-file ~/deploy-token --name support-bot${rest}`;

/** The quickstart's commands, in the order it runs them, and the reference page's extra forms. */
export const STEPS: readonly Step[] = [
  { id: "token-refused", command: `omega deploy list --control-plane ${CONTROL_PLANE} --token-file ~/old-token`, exit: 1 },
  { id: "deploy", command: `omega deploy --control-plane ${CONTROL_PLANE} --token-file ~/deploy-token`, exit: 0 },
  { id: "status", command: manage("status"), exit: 0 },
  { id: "logs", command: manage("logs"), exit: 0 },
  { id: "logs-build", command: manage("logs", " --build"), exit: 0 },
  { id: "list", command: `omega deploy list --control-plane ${CONTROL_PLANE} --token-file ~/deploy-token`, exit: 0 },
  { id: "list-json", command: `omega deploy list --control-plane ${CONTROL_PLANE} --token-file ~/deploy-token --json`, exit: 0 },
  {
    id: "redeploy",
    command: `omega deploy --control-plane ${CONTROL_PLANE} --token-file ~/deploy-token \\\n  --env SUPPORT_TONE=friendly`,
    exit: 0
  },
  { id: "revisions", command: manage("revisions"), exit: 0 },
  {
    id: "rollback-refused",
    command: `omega deploy rollback 1 --control-plane ${CONTROL_PLANE} \\\n  --token-file ~/deploy-token --name support-bot --yes`,
    exit: 1,
    before: (stub) => { stub.refuseNextRollback(3); }
  },
  {
    id: "rollback",
    command: `omega deploy rollback 1 --control-plane ${CONTROL_PLANE} \\\n  --token-file ~/deploy-token --name support-bot --yes`,
    exit: 0
  },
  { id: "status-after-rollback", command: manage("status"), exit: 0 },
  { id: "rotate-token", command: manage("rotate-token", " --yes"), exit: 0 },
  { id: "teardown", command: manage("teardown", " --yes"), exit: 0 },
  { id: "list-after-teardown", command: `omega deploy list --control-plane ${CONTROL_PLANE} --token-file ~/deploy-token`, exit: 0 },
  { id: "status-after-teardown", command: manage("status"), exit: 1 }
];

/** The CI form: no token file, the workspace token in OMEGA_CONTROL_PLANE_TOKEN, and JSON output. */
export const CI_STEPS: readonly Step[] = [
  { id: "ci-deploy", command: `omega deploy --control-plane ${CONTROL_PLANE} --json`, exit: 0, env: { OMEGA_CONTROL_PLANE_TOKEN: WORKSPACE_TOKEN } },
  {
    id: "ci-status",
    command: `omega deploy status --control-plane ${CONTROL_PLANE} --name support-bot --json`,
    exit: 0,
    env: { OMEGA_CONTROL_PLANE_TOKEN: WORKSPACE_TOKEN }
  }
];

export interface StepRun {
  readonly id: string;
  readonly command: string;
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The requests this command made, with the stand-in's answers. */
  readonly exchanges: readonly StubExchange[];
  /** The requests this command sent to the deployment's own URL, with the stand-in's answers. */
  readonly served: readonly StubExchange[];
}

export interface TokenFile {
  /** As a page shows it. */
  readonly path: string;
  readonly mode: number;
  readonly content: string;
}

export interface Session {
  readonly runs: readonly StepRun[];
  readonly exchanges: readonly StubExchange[];
  /** Every request sent to the deployment's own URL. */
  readonly served: readonly StubExchange[];
  /** The stand-in's own URL, before `show` replaces it. */
  readonly stubUrl: string;
  /** The access-token files under the project's .omega/deploy/control-plane/ when the last command had run. */
  readonly tokenFiles: readonly TokenFile[];
  /** Text as a page shows it. */
  show(text: string): string;
}

/** The directory name `omega deploy` keeps a control plane's tokens under: origin-v1- and the sha256 of the origin. */
export function hostKey(url: string): string {
  return `origin-v1-${createHash("sha256").update(new URL(url).origin).digest("hex")}`;
}

function run(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ exit: number | null; stdout: string; stderr: string }> {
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

function tokenFiles(dir: string, show: (text: string) => string): TokenFile[] {
  const out: TokenFile[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names.sort()) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) out.push(...tokenFiles(path, show));
    else if (name === "token") out.push({ path: show(path), mode: stat.mode & 0o777, content: readFileSync(path, "utf8") });
  }
  return out;
}

/** Run `steps` in order (up to and including `until`) against a new stand-in control plane, in a new scratch HOME. */
export async function runSession(steps: readonly Step[] = STEPS, until?: string): Promise<Session> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-deploy-docs-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const project = join(home, "support-bot");
  mkdirSync(home);
  mkdirSync(bin);
  cpSync(PROJECT, project, { recursive: true });
  writeFileSync(join(home, "deploy-token"), `${WORKSPACE_TOKEN}\n`, { mode: 0o600 });
  writeFileSync(join(home, "old-token"), "test-token-revoked\n", { mode: 0o600 });
  const shim = join(bin, "omega");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${OMEGA_CLI}" "$@"\n`);
  chmodSync(shim, 0o755);
  const stub = await startStubControlPlane({ serveDeployments: true });
  const pairs: readonly (readonly [string, string])[] = [[stub.url, CONTROL_PLANE], [hostKey(stub.url), hostKey(CONTROL_PLANE)], [home, SHOWN_HOME]];
  // The deployments' URLs first: each starts with a loopback address that the stand-in's own may be a prefix of.
  const show = (text: string) => [...stub.servedUrls().map(({ url, shown }) => [url, shown] as const), ...pairs]
    .reduce((out, [from, to]) => out.split(from).join(to), text);
  const runs: StepRun[] = [];
  try {
    for (const step of steps) {
      step.before?.(stub);
      const env: NodeJS.ProcessEnv = {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: home,
        TMPDIR: tmpdir(),
        OMEGA_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
        NODE_NO_WARNINGS: "1",
        ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS }),
        ...step.env
      };
      const first = stub.exchanges.length;
      const firstServed = stub.served.length;
      const result = await run(step.command.split(CONTROL_PLANE).join(stub.url), project, env);
      runs.push({ id: step.id, command: step.command, ...result, exchanges: stub.exchanges.slice(first), served: stub.served.slice(firstServed) });
      if (step.id === until) break;
    }
    return {
      runs, exchanges: stub.exchanges, served: stub.served, stubUrl: stub.url,
      tokenFiles: tokenFiles(join(project, ".omega", "deploy", "control-plane"), show), show
    };
  } finally {
    await stub.close();
    rmSync(root, { recursive: true, force: true });
  }
}

/** What one step printed, as a page shows it: standard output, then standard error. */
export function shownLines(session: Session, id: string): string[] {
  const found = session.runs.find((item) => item.id === id);
  if (found === undefined) throw new Error(`The session ran no step named ${id}.`);
  return session.show(found.stdout + found.stderr).replace(/\n+$/, "").split("\n");
}

export async function main(id = process.argv[2] ?? "deploy"): Promise<string[]> {
  const steps = CI_STEPS.some((step) => step.id === id) ? CI_STEPS : STEPS;
  if (!steps.some((step) => step.id === id)) {
    throw new Error(`No step named ${id}. Steps: ${[...STEPS, ...CI_STEPS].map((step) => step.id).join(", ")}.`);
  }
  const session = await runSession(steps, id);
  for (const ran of session.runs) {
    const expected = steps.find((step) => step.id === ran.id)?.exit;
    if (ran.exit !== expected) throw new Error(`${ran.id} exited ${String(ran.exit)}, not ${String(expected)}: ${session.show(ran.stderr)}`);
  }
  const lines = shownLines(session, id);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
