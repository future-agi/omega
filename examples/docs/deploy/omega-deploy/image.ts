// The `omega deploy dockerfile` and `omega deploy build` commands of the `omega deploy` reference, run the way a
// reader runs them: each one through `sh -c`, in a copy of support-bot/ under a scratch HOME, with an `omega` on
// PATH. None of them needs Docker: dockerfile only writes files, and the build shown is refused before Docker is
// called. What each command printed is shown with the scratch HOME put back as a reader would see it (/home/me).
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <step>
// prints what one step printed, its standard output and then its standard error.
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { OMEGA_CLI, PROJECT, SHOWN_HOME } from "./session.ts";

export interface ImageStep {
  readonly id: string;
  /** The command exactly as the page shows it. */
  readonly command: string;
  /** The exit code it must end with. */
  readonly exit: number;
}

/** The reference page's dockerfile and build commands, in the order they run. */
export const IMAGE_STEPS: readonly ImageStep[] = [
  { id: "dockerfile-stdout", command: "omega deploy dockerfile --stdout", exit: 0 },
  { id: "dockerfile", command: "omega deploy dockerfile", exit: 0 },
  { id: "dockerfile-inside-project", command: "omega deploy dockerfile --out docker", exit: 1 },
  { id: "build-reserved-tag", command: "omega deploy build --tag registry.example.com/team/support-bot:r5", exit: 1 }
];

/** Where `omega deploy dockerfile` writes by default, under the project. */
export const DOCKERFILE_DIR = join(".omega", "deploy", "dockerfile", "support-bot");

export interface ImageRun {
  readonly id: string;
  readonly command: string;
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The files under the project's .omega/deploy/dockerfile/ after the command, relative to it, sorted. */
  readonly written: readonly string[];
  /** Whether the project has a docker/ directory after the command. */
  readonly dockerDir: boolean;
}

export interface ImageSession {
  readonly runs: readonly ImageRun[];
  /** The files `omega deploy dockerfile` wrote, by path relative to the project, read when the last command had run. */
  readonly files: Readonly<Record<string, Buffer>>;
  /** Text as the page shows it. */
  show(text: string): string;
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

function filesUnder(dir: string, root: string = dir): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.sort().flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path, root) : [relative(root, path)];
  });
}

/** Run the steps in order (up to and including `until`) in a copy of support-bot/ under a new scratch HOME. */
export async function runImageSession(until?: string): Promise<ImageSession> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-deploy-image-docs-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const project = join(home, "support-bot");
  mkdirSync(home);
  mkdirSync(bin);
  cpSync(PROJECT, project, { recursive: true });
  const shim = join(bin, "omega");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${OMEGA_CLI}" "$@"\n`);
  chmodSync(shim, 0o755);
  const show = (text: string) => text.split(home).join(SHOWN_HOME);
  const runs: ImageRun[] = [];
  try {
    for (const step of IMAGE_STEPS) {
      const env: NodeJS.ProcessEnv = {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: home,
        TMPDIR: tmpdir(),
        OMEGA_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
        NODE_NO_WARNINGS: "1",
        ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
      };
      const result = await run(step.command, project, env);
      runs.push({
        id: step.id, command: step.command, ...result,
        written: filesUnder(join(project, ".omega", "deploy", "dockerfile")),
        dockerDir: existsSync(join(project, "docker"))
      });
      if (step.id === until) break;
    }
    const files: Record<string, Buffer> = {};
    for (const file of filesUnder(join(project, DOCKERFILE_DIR))) files[join(DOCKERFILE_DIR, file)] = readFileSync(join(project, DOCKERFILE_DIR, file));
    return { runs, files, show };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** What one step printed, as the page shows it: standard output, then standard error. */
export function imageLines(session: ImageSession, id: string): string[] {
  const found = session.runs.find((item) => item.id === id);
  if (found === undefined) throw new Error(`The session ran no step named ${id}.`);
  return session.show(found.stdout + found.stderr).replace(/\n+$/, "").split("\n");
}

export async function main(id = process.argv[2] ?? "dockerfile"): Promise<string[]> {
  if (!IMAGE_STEPS.some((step) => step.id === id)) {
    throw new Error(`No step named ${id}. Steps: ${IMAGE_STEPS.map((step) => step.id).join(", ")}.`);
  }
  const session = await runImageSession(id);
  for (const ran of session.runs) {
    const expected = IMAGE_STEPS.find((step) => step.id === ran.id)?.exit;
    if (ran.exit !== expected) throw new Error(`${ran.id} exited ${String(ran.exit)}, not ${String(expected)}: ${session.show(ran.stderr)}`);
  }
  const lines = imageLines(session, id);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
