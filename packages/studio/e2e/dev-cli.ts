// Driving the BUILT `omega dev` CLI as a real OS process for the Studio e2e suites: a fresh copy of the Studio
// fixture project, a temp HOME/XDG with no provider or tracing credentials (OMEGA_FI_TRACING=off unless a test
// overrides it), the printed URL and key, polling, and the dev event stream. Nothing here fakes anything.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient, type StudioDevEvent, type StudioSseFrame } from "@omega/studio-protocol";
import { linkStudioModules, WORKER_STARTUP_ENV } from "./project-node-modules.js";
import { devKeyIn } from "./dev-key-file.js";

export const repo = fileURLToPath(new URL("../../../", import.meta.url));
export const cli = path.join(repo, "packages", "cli", "dist", "index.js");
const fixture = path.join(repo, "packages", "studio", "fixtures", "studio-fixture");

export interface Dev {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly url: string;
  readonly token: string;
  readonly client: StudioClient;
  readonly stdout: () => string;
  readonly exited: Promise<unknown>;
}

const children = new Set<ChildProcess>();
const dirs: string[] = [];

function childEnv(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const dropped = /^(OTEL_|OMEGA_TRACE|FI_)|_API_KEY$|_TOKEN$|^GOOGLE_|^VERTEX|^ANTHROPIC|^OPENAI|^GEMINI/;
  // The runner's own NODE_OPTIONS (a vitest heap size) is no worker startup G1 admits (project-node-modules.ts);
  // `extra` still sets one for a test that means it.
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !dropped.test(name) && !WORKER_STARTUP_ENV.test(name))),
    HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"), XDG_STATE_HOME: path.join(dir, "xdg-state"), GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"),
    OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off", ...extra
  };
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) mkdirSync(env[key]!, { recursive: true });
  return env;
}

export async function tempDir(name: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), `omega-studio-w4-${name}-`)));
  dirs.push(dir);
  return dir;
}

/**
 * A fresh copy of the fixture project that resolves @omega/core (and each package the fixture in the repo resolves)
 * through the layout G1 admits: a real node_modules directory, @omega/core one link to the checkout core.
 */
export async function fixtureCopy(name: string): Promise<string> {
  const copy = path.join(await tempDir(name), "project");
  cpSync(fixture, copy, { recursive: true });
  linkStudioModules(copy);
  return copy;
}

export function startDev(project: string, extra: readonly string[] = [], env: NodeJS.ProcessEnv = {}): Promise<Dev> {
  const child = spawn(process.execPath, [cli, "dev", "--port", "0", ...extra], {
    cwd: project, env: childEnv(path.dirname(project), env), stdio: ["ignore", "pipe", "pipe"]
  });
  children.add(child);
  let out = "";
  let err = "";
  const exited = new Promise((resolve) => { child.on("close", (code, signal) => { children.delete(child); resolve({ code, signal }); }); });
  return new Promise((resolve, reject) => {
    child.stdout!.on("data", (chunk) => {
      out += String(chunk);
      const url = out.match(/^Open (http:\/\/127\.0\.0\.1:\d+)\/(?:#t=|$)/m)?.[1];
      if (url !== undefined && out.includes("Runs are kept in")) {
        const token = devKeyIn(project);
        resolve({ child, pid: child.pid!, url, token, client: new StudioClient({ baseUrl: url, token }), stdout: () => out + err, exited });
      }
    });
    child.stderr!.on("data", (chunk) => { err += String(chunk); });
    void exited.then(() => reject(new Error(`omega dev exited before listening: ${err}`)));
  });
}

export async function poll<T>(read: () => Promise<T> | T, done: (value: T) => boolean, label: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value).slice(0, 300)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Follows the dev stream, collecting every worker event (replayed ones too). */
export function followDev(dev: Dev): { readonly events: StudioDevEvent[]; stop(): void } {
  const events: StudioDevEvent[] = [];
  const controller = new AbortController();
  const stream = dev.client.streamDev({ signal: controller.signal, onFrame: (frame: StudioSseFrame) => {
    if (frame.event.startsWith("studio.worker.")) events.push(JSON.parse(frame.data) as StudioDevEvent);
  } });
  void stream.done.catch(() => undefined);
  return { events, stop: () => controller.abort() };
}

/** Kills every omega dev this module started and still runs (afterEach). */
export function killDevs(): void { for (const child of children) child.kill("SIGKILL"); }

/** Removes every temp directory this module made (afterAll). */
export async function removeTempDirs(): Promise<void> {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

/** A started `omega dev` that is not waited on to listen (a start meant to fail): its exit, stdout and stderr. */
export interface DevProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  readonly stdout: () => string;
  readonly stderr: () => string;
}

export function spawnDev(project: string, extra: readonly string[] = []): DevProcess {
  const child = spawn(process.execPath, [cli, "dev", "--port", "0", ...extra], {
    cwd: project, env: childEnv(path.dirname(project)), stdio: ["ignore", "pipe", "pipe"]
  });
  children.add(child);
  let out = "";
  let err = "";
  child.stdout!.on("data", (chunk) => { out += String(chunk); });
  child.stderr!.on("data", (chunk) => { err += String(chunk); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => { children.delete(child); resolve({ code, signal }); });
  });
  return { child, exited, stdout: () => out, stderr: () => err };
}
