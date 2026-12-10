// Lane L5's e2e helpers (STUDIO-10X §14.2: each lane's specs are its own files). Workspaces for the samples project, an
// empty folder and a real `omega init` scaffold, each with a temp HOME/XDG/git config and no provider or tracing
// credentials (the live suite passes only Vertex's through); `omega dev` in a pseudo-terminal, as a person starts it;
// and evidence screenshots at 1440 and 390, light and dark, under `.omega/studio-10x/s1-l5/`. Nothing here changes
// the page.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "playwright";
import { CLI, linkProjectModules, omegaDevEnv, REPO, type EngineName } from "./harness.js";

export const SAMPLES = path.join(REPO, "packages", "studio", "samples", "support-desk");
const CREDENTIALS = /^(OTEL_|OMEGA_TRACE|FI_|OMEGA_VERTEX)|_API_KEY$|_TOKEN$|^GOOGLE_|^VERTEX|^ANTHROPIC|^OPENAI|^GEMINI|^BROWSER$/;

/** The live suite runs only when asked and only with a Vertex credential file to pass through. */
export function liveCredentials(): string | undefined {
  return process.env.STUDIO_E2E_LIVE === "1" ? process.env.GOOGLE_APPLICATION_CREDENTIALS : undefined;
}

export interface L5Workspace {
  readonly dir: string;
  readonly project: string;
  readonly env: NodeJS.ProcessEnv;
}

/** A temp directory holding HOME, XDG and git config, and an env with no provider, tracing or browser variables. */
async function base(name: string, extra: NodeJS.ProcessEnv = {}): Promise<Omit<L5Workspace, "project">> {
  const root = process.env.STUDIO_L5_TMP ?? tmpdir();
  mkdirSync(root, { recursive: true });
  const dir = realpathSync(await mkdtemp(path.join(root, `omega-studio-l5-${name}-`)));
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !CREDENTIALS.test(key))),
    HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"), XDG_STATE_HOME: path.join(dir, "xdg-state"), GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"),
    OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off", ...extra
  };
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) mkdirSync(env[key]!, { recursive: true });
  return { dir, env };
}

/** A copy of the samples project (support-desk); `live` passes the Vertex credential file through. */
export async function samplesWorkspace(name: string, live?: string): Promise<L5Workspace> {
  const { dir, env } = await base(name, live === undefined ? {} : { GOOGLE_APPLICATION_CREDENTIALS: live });
  const project = path.join(dir, "support-desk");
  cpSync(SAMPLES, project, { recursive: true, filter: (source) => !source.includes(`${path.sep}.omega`) });
  linkProjectModules(project);
  return { dir, project, env };
}

/** An empty folder (no omega.studio.json, no omega init files). */
export async function emptyWorkspace(name: string): Promise<L5Workspace> {
  const { dir, env } = await base(name);
  const project = path.join(dir, "scratch");
  mkdirSync(project);
  return { dir, project, env };
}

/** A real `omega init` scaffold (the built CLI, the keyless echo model), resolving @omega/core as the repository does. */
export async function initWorkspace(name: string): Promise<L5Workspace> {
  const { dir, env } = await base(name);
  const made = spawnSync(process.execPath, [CLI, "init", "desk", "--name", "Desk helper", "--model", "echo", "--brief", "Answer refund questions", "--sandbox", "none"],
    { cwd: dir, env, encoding: "utf8" });
  if (made.status !== 0) throw new Error(`omega init failed: ${made.stderr || made.stdout}`);
  const project = path.join(dir, "desk");
  linkProjectModules(project);
  return { dir, project, env };
}

/** A free loopback port that is not one of the owner's (4190 to 4192) and that browsers open. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => (port >= 4190 && port <= 4192 ? freePort().then(resolve, reject) : resolve(port)));
    });
  });
}

export interface TerminalDev {
  readonly child: ChildProcess;
  readonly output: () => string;
  /** Types into omega dev's terminal (its `o` and `q` keys). */
  type(text: string): void;
  /** Presses q and lets the terminal go; resolves with omega dev's terminal's exit code. */
  quit(): Promise<number | null>;
  readonly exited: Promise<number | null>;
}

const terminals = new Set<ChildProcess>();
/** Kills every terminal this module started, with everything in it (each runs in its own process group). */
export function killTerminals(): void {
  for (const child of terminals) { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ } }
}

/** `omega dev` in a pseudo-terminal (`script`), as a person starts it; resolves once it printed its keys line. */
export function startInTerminal(project: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<TerminalDev> {
  // In a terminal omega dev opens Studio with the program BROWSER names: the spec names its own (a recorder script, or
  // none), and base() drops an inherited one, so no real browser opens.
  if ((env.BROWSER ?? "").trim() === "") throw new Error("e2e setup: startInTerminal needs BROWSER (a recorder script or none)");
  const command = [process.execPath, CLI, "dev", ...args];
  const quoted = command.map((part) => `'${part.replace(/'/g, "'\\''")}'`).join(" ");
  // `script` gives omega dev a terminal. Its own stdin must be a pipe, not the socket Node's spawn makes (macOS's
  // script refuses a socket), so `cat` carries what the test types into a real pipe.
  const inner = process.platform === "darwin" ? `script -q /dev/null ${quoted}` : `script -qfec ${JSON.stringify(quoted)} /dev/null`;
  // omega dev, through sh, cat and script, without the sign-in guard's preload, which Studio refuses by design (omegaDevEnv).
  const child = spawn("sh", ["-c", `cat | ${inner}`], { cwd: project, env: omegaDevEnv(env), stdio: ["pipe", "pipe", "pipe"], detached: true });
  terminals.add(child);
  let out = "";
  child.stdout!.on("data", (chunk) => { out += String(chunk); });
  child.stderr!.on("data", (chunk) => { out += String(chunk); });
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => { terminals.delete(child); resolve(code); }));
  const dev: TerminalDev = {
    child, output: () => out.replace(/\r/g, ""), type: (text) => { child.stdin!.write(text); }, exited,
    // `cat` holds the pipeline open until its stdin ends, so q is followed by the end of what the test types.
    quit: () => { child.stdin!.write("q"); child.stdin!.end(); return exited; }
  };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`omega dev did not finish starting in a terminal:\n${dev.output()}`)), 60_000);
    child.stdout!.on("data", () => { if (dev.output().includes("Press o to open Studio, q to stop")) { clearTimeout(timer); resolve(dev); } });
    void exited.then(() => { clearTimeout(timer); reject(new Error(`omega dev exited before it started:\n${dev.output()}`)); });
  });
}

/** Where lane L5's evidence goes: the repository's ignored `.omega/` tree (STUDIO_L5_EVIDENCE overrides). */
export function evidenceDir(): string {
  const dir = process.env.STUDIO_L5_EVIDENCE ?? path.join(REPO, ".omega", "studio-10x", "s1-l5");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Screenshots the page at 1440 and 390, light and dark; returns the widest scrollWidth seen at 390 (P10). */
export async function shoot(page: Page, engine: EngineName, name: string): Promise<number> {
  const before = page.viewportSize() ?? { width: 1280, height: 800 };
  let narrow = 0;
  for (const width of [1440, 390] as const) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(150);
      if (width === 390) narrow = Math.max(narrow, await page.evaluate(() => document.documentElement.scrollWidth));
      await page.screenshot({ path: path.join(evidenceDir(), `${engine}-${name}-${width}-${theme}.png`), caret: "initial" });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(before);
  return narrow;
}

/** The page's visible text. */
export const pageText = (page: Page) => page.evaluate(() => document.body.innerText);
