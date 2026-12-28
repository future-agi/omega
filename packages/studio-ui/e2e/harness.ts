// The e2e harness: the BUILT `omega dev` (packages/cli/dist) as a real OS process on a copy of the Studio
// fixture project, with a temp HOME/XDG and no provider or tracing credentials, and real browsers
// (Playwright 1.60.0: Chromium, Firefox, WebKit). Every browser context aborts and records any request to a
// host that is not loopback, and records every Content-Security-Policy violation the page reports.

import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserContextOptions, type BrowserType, type Page } from "playwright";
import { withoutSignInGuardNodeOptions } from "../../../scripts/lib/no-sign-in-guard.mjs";
import { FIREFOX_E2E_PREFS } from "./firefox-prefs.js";

export const REPO = fileURLToPath(new URL("../../../", import.meta.url));
export const CLI = path.join(REPO, "packages", "cli", "dist", "index.js");
const FIXTURE = path.join(REPO, "packages", "studio", "fixtures", "studio-fixture");
const STUDIO_MODULES = path.join(REPO, "packages", "studio", "node_modules");

export type EngineName = "chromium" | "firefox" | "webkit";
const ENGINE_TYPES: Readonly<Record<EngineName, BrowserType>> = { chromium, firefox, webkit };

/** The engines to run (STUDIO_E2E_ENGINES, comma-separated; default all three). */
export function e2eEngines(): EngineName[] {
  const names = (process.env.STUDIO_E2E_ENGINES ?? "chromium,firefox,webkit").split(",").map((item) => item.trim()).filter(Boolean);
  for (const name of names) if (!(name in ENGINE_TYPES)) throw new Error(`Unknown engine ${name}`);
  return names as EngineName[];
}

/** Where screenshots go (STUDIO_E2E_ARTIFACTS; default a temp directory). */
export function artifactsDir(): string {
  const dir = process.env.STUDIO_E2E_ARTIFACTS ?? path.join(tmpdir(), "omega-studio-e2e-artifacts");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export const isLoopbackHost = (host: string) => /^(127\.\d+\.\d+\.\d+|::1|localhost)$/i.test(host.replace(/^\[|\]$/g, ""));

/**
 * Gives `project` the node_modules layout Studio loads a project's packages from, the one its Start from a sample
 * writes (packages/studio/src/start-sample/start-sample.ts): node_modules and each scope are real directories in the
 * project, and each package is one link that names its real directory. Studio refuses a project whose node_modules
 * is itself a link. The packages are the ones packages/studio/node_modules holds, so a project's modules resolve what
 * they would from the Studio package, and @omega/core is the core omega dev's worker runs on.
 */
export function linkProjectModules(project: string): void {
  const modules = path.join(project, "node_modules");
  mkdirSync(modules);
  for (const name of readdirSync(STUDIO_MODULES)) {
    if (name.startsWith(".")) continue;
    // Studio loads the published core (@future-agi/omega-core) only from an installed package store, never from a link.
    if (name === "@future-agi") throw new Error(`e2e setup: ${STUDIO_MODULES} holds ${name}; a project here links only this checkout's packages`);
    const from = path.join(STUDIO_MODULES, name);
    if (!name.startsWith("@")) { symlinkSync(realpathSync(from), path.join(modules, name), "dir"); continue; }
    mkdirSync(path.join(modules, name));
    for (const member of readdirSync(from)) symlinkSync(realpathSync(path.join(from, member)), path.join(modules, name, member), "dir");
  }
}

/**
 * The environment omega dev starts with: `env` without the test sign-in guard's NODE_OPTIONS entry, every other option
 * and variable kept (NODE_OPTIONS left out when the guard was all it held). Studio refuses to start its worker under
 * any preload (--import, --require, a loader), a test's included, so the guard cannot ride NODE_OPTIONS into omega dev.
 * Nor is it needed there: the e2e projects are keyless, so no sign-in can start; startDev passes --no-open and reads
 * omega dev's output through a pipe, not a terminal, so omega dev opens no browser; and a terminal start
 * (l5-support.ts startInTerminal) opens only the program its spec names in BROWSER. The guard stays on this test
 * process (which starts the browsers) and on every other Node process a spec starts, such as omega init.
 */
export function omegaDevEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: options, ...rest } = env;
  const kept = withoutSignInGuardNodeOptions(options ?? "");
  return kept === "" ? rest : { ...rest, NODE_OPTIONS: kept };
}

/** A temp directory with HOME, XDG and git config kept inside it, and a copy of the fixture project. */
export async function workspace(name: string): Promise<{ readonly dir: string; readonly project: string; readonly env: NodeJS.ProcessEnv }> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), `omega-studio-ui-e2e-${name}-`)));
  const project = path.join(dir, "project");
  cpSync(FIXTURE, project, { recursive: true });
  linkProjectModules(project);
  const dropped = /^(OTEL_|OMEGA_TRACE|FI_)|_API_KEY$|_TOKEN$|^GOOGLE_|^VERTEX|^ANTHROPIC|^OPENAI|^GEMINI/;
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !dropped.test(key))),
    HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"), XDG_STATE_HOME: path.join(dir, "xdg-state"), GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"),
    OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off"
  };
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) mkdirSync(env[key]!, { recursive: true });
  return { dir, project, env };
}

export interface DevServer {
  readonly child: ChildProcess;
  readonly url: string;
  readonly port: number;
  readonly token: string;
  /** The link omega dev printed: `<url>/#t=<token>`. */
  readonly link: string;
  readonly stdout: () => string; readonly stderr: () => string;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  /** GET or POST to the API with this start's token. */
  api<T = any>(route: string, body?: unknown): Promise<T>;
}

const running = new Set<ChildProcess>();
export function killAllDevServers(): void { for (const child of running) child.kill("SIGKILL"); }

/**
 * Starts the built `omega dev` in `project` (on `port`, default any free one; `args` are further flags, such as
 * `--max-concurrent-runs 1`) and waits for its printed link.
 */
export function startDev(project: string, env: NodeJS.ProcessEnv, port = 0, args: readonly string[] = []): Promise<DevServer> {
  if (!existsSync(CLI)) throw new Error(`The Studio e2e drives the built CLI; build it first (pnpm --filter "@omega/cli..." build): ${CLI} is missing`);
  // Without the sign-in guard's preload, which Studio refuses by design (omegaDevEnv); --no-open and a piped stdout
  // keep omega dev from opening a browser.
  const child = spawn(process.execPath, [CLI, "dev", "--port", String(port), "--no-open", ...args], {
    cwd: project, env: omegaDevEnv(env), stdio: ["ignore", "pipe", "pipe"]
  });
  running.add(child);
  let out = "";
  let err = "";
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => { running.delete(child); resolve({ code, signal }); });
  });
  return new Promise((resolve, reject) => {
    child.stdout!.on("data", (chunk) => {
      out += String(chunk);
      // Output that is not a terminal (this pipe) leaves the key out of each link; the key is the one OMEGA_STUDIO_TOKEN
      // supplies, else the one in the project's .omega/studio.key.
      const match = out.match(/Open (http:\/\/127\.0\.0\.1:(\d+))\/(?:#t=<key>)?(?=\s)/);
      if (match === null || !out.includes("Runs are kept in")) return;
      const url = match[1]!;
      const token = env.OMEGA_STUDIO_TOKEN ?? readFileSync(path.join(project, ".omega", "studio.key"), "utf8").trim();
      const api = async (route: string, body?: unknown) => {
        const response = await fetch(url + route, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
        return response.json();
      };
      resolve({ child, url, port: Number(match[2]), token, link: `${url}/#t=${token}`, stdout: () => out, stderr: () => err, exited, api });
    });
    child.stderr!.on("data", (chunk) => { err += String(chunk); });
    void exited.then((exit) => reject(new Error(`omega dev exited ${exit.code ?? exit.signal} before listening: ${err}`)));
  });
}

export interface WatchedContext {
  readonly context: BrowserContext;
  /** Requests to a host that is not loopback: aborted, recorded here. */
  readonly elsewhere: string[];
  /** Every loopback request: URL and its Authorization header. */
  readonly requests: Array<{ readonly url: string; readonly authorization: string | undefined }>;
  /** CSP violations the page reported (`directive blockedURI`). */
  readonly violations: string[];
  /** Uncaught page errors. */
  readonly errors: string[];
}

export async function launchEngine(engine: EngineName, env: NodeJS.ProcessEnv): Promise<Browser> {
  // Firefox without its COOP process switch, which Playwright's Firefox driver loses pages to (firefox-prefs.ts).
  return ENGINE_TYPES[engine].launch({ headless: true, env: { ...env } as Record<string, string>, ...(engine === "firefox" ? { firefoxUserPrefs: { ...FIREFOX_E2E_PREFS } } : {}) });
}

/** The default page size: 1280x800, or STUDIO_E2E_VIEWPORT ("1440x900", "390x844") to run a suite at another width. */
export function e2eViewport(): { width: number; height: number } {
  const match = /^(\d+)x(\d+)$/.exec(process.env.STUDIO_E2E_VIEWPORT?.trim() ?? "");
  return match === null ? { width: 1280, height: 800 } : { width: Number(match[1]), height: Number(match[2]) };
}

/** Exact pageerror messages that are browser layout notices rather than script errors. */
export const BENIGN_PAGE_ERRORS: readonly string[] = [
  // WebKit's notice that a resize callback's layout ran into the next frame; not a script error.
  "ResizeObserver loop completed with undelivered notifications."
];

/** A browser context that aborts and records non-loopback requests and records CSP violations and page errors. */
export async function watchedContext(browser: Browser, options: BrowserContextOptions = {}): Promise<WatchedContext> {
  const context = await browser.newContext({ viewport: e2eViewport(), ...options });
  const watched: WatchedContext = { context, elsewhere: [], requests: [], violations: [], errors: [] };
  const guardLog = path.join(artifactsDir(), "browser-guard.jsonl");
  appendFileSync(guardLog, JSON.stringify({ kind: "loaded", refused: 0 }) + "\n");
  await context.route("**/*", (route) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.protocol === "data:" || target.protocol === "blob:") return route.continue();
    if (!isLoopbackHost(target.hostname)) {
      watched.elsewhere.push(target.href);
      // Persist each refusal immediately, without URLs, headers or request content.
      appendFileSync(guardLog, JSON.stringify({ kind: "refused", host: target.hostname,
        port: Number(target.port || (target.protocol === "https:" ? 443 : 80)), count: watched.elsewhere.length }) + "\n");
      return route.abort();
    }
    watched.requests.push({ url: target.href, authorization: request.headers().authorization });
    // A page that takes its own routes off while a file is on its way gives that request to this handler twice.
    return route.continue().catch((error: unknown) => { if (!String(error).includes("already handled")) throw error; });
  });
  await context.exposeBinding("__studioCspViolation", (_source, text: string) => { watched.violations.push(text); });
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (window as unknown as { __studioCspViolation(text: string): void }).__studioCspViolation(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  context.on("page", (page) => {
    page.on("pageerror", (error) => {
      if (BENIGN_PAGE_ERRORS.includes(error.message)) return;
      watched.errors.push(String(error));
    });
  });
  return watched;
}

export interface LoopbackProxy {
  readonly port: number;
  /** Resets every open connection, both sides: the page sees its streams and requests cut, as on a real drop. */
  cut(): void;
  /** While on, new connections are reset at once (the server cannot be reached). */
  refuse(on: boolean): void;
  close(): Promise<void>;
}

/** A loopback TCP proxy to `port` that a test can cut: the page talks to omega dev through it. */
export function loopbackProxy(port: number): Promise<LoopbackProxy> {
  const pairs = new Set<readonly [net.Socket, net.Socket]>();
  let refusing = false;
  const server = net.createServer((client) => {
    if (refusing) { client.resetAndDestroy(); return; }
    const upstream = net.connect(port, "127.0.0.1");
    const pair = [client, upstream] as const;
    pairs.add(pair);
    client.pipe(upstream);
    upstream.pipe(client);
    const end = () => { pairs.delete(pair); client.destroy(); upstream.destroy(); };
    for (const socket of pair) { socket.on("error", end); socket.on("close", end); }
  });
  const cut = () => {
    for (const [client, upstream] of [...pairs]) { client.resetAndDestroy(); upstream.destroy(); }
    pairs.clear();
  };
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    port: (server.address() as net.AddressInfo).port,
    cut,
    refuse: (on) => { refusing = on; },
    close: () => new Promise<void>((done) => { cut(); server.close(() => done()); })
  })));
}

/**
 * At phone width (< 600 px) the chat bar's Run settings are one summary row that opens them as a sheet (the assistant,
 * the model, the project, then "Ran with …" and the reasoning effort); specs open that sheet themselves. An older bar kept
 * some of them behind ⋯ > "Show more choices": open that row where a bar still offers it; elsewhere do nothing.
 */
export async function showRunSettings(page: Page): Promise<void> {
  const size = page.viewportSize();
  if (size === null || size.width >= 600) return;
  const menu = page.locator('[data-testid="chat-menu"]');
  const reached = await menu.or(page.locator('[data-testid="story-action-settings"]')).first().waitFor({ state: "visible", timeout: 8_000 }).then(() => true, () => false);
  if (!reached || !(await menu.isVisible()) || await page.locator('[data-testid="chat-run-settings-row"]').count() > 0) return;
  await menu.click();
  const item = page.locator('[data-testid="chat-run-settings"]');
  if (await item.count() === 0) { await page.keyboard.press("Escape"); return; }
  await item.click();
  // The row may hold nothing but what the bar shows with it (the assistant select); then it is in the page but takes no room.
  await page.locator('[data-testid="chat-run-settings-row"]').waitFor({ state: "attached" });
}

/**
 * Waits until nothing on the page is still changing its look, but an endless pulse (a working card). A switch of theme fades the
 * colours over `--ds-duration-fast`; a contrast measured in between is of a colour nobody is left with.
 */
export async function settledLook(page: Page): Promise<void> {
  await page.waitForFunction(() => document.getAnimations()
    .every((animation) => animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity), undefined, { timeout: 5_000 });
}
