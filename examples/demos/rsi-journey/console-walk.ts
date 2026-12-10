// record.sh --console, part (c): after the CLI take, build Omega Console in a local Console checkout, serve it with
// `vite preview` pointed at the take's `omega serve` (OMEGA_CORE_SERVER_URL, OMEGA_CORE_SERVER_TOKEN_FILE, and
// OMEGA_CORE_SERVER_OPERATOR_KEY_FILE: a temporary file with a random operator key this script creates), and walk it
// with Playwright, video on: Console's Core runs page (/console#/core-runs), then one v0 run and one v1 run, opened
// by run id. The video goes to <out>/console-walk.mp4. The walk is adapted from the Console's
// apps/console/e2e/core-runs-walk.spec.ts (1440 wide); it is written into <console>/apps/console/.rsi-journey-walk/
// for the run (so it resolves that checkout's @playwright/test) and removed after.
//
// Access: the standalone Console needs a signed-in session and an operator key. The walk signs in with the Console's
// installAuthenticatedConsoleFixture (apps/console/e2e/account-auth-fixture.ts, imported at run time), or, when
// that import fails, with the same fixture inline (/os and /auth/me answered by the page's routes). Either way the
// page's settings carry the operator key. The Core token never reaches the page: vite preview's proxy adds it.
//
//   OMEGA_CONSOLE_REPO=<console checkout> node --import tsx examples/demos/rsi-journey/console-walk.ts <out> <serve url> <token file> <v0 run id> <v1 run id>
//   node --import tsx examples/demos/rsi-journey/console-walk.ts --run-id v0|v1 <runs file>   # prints the run id the walk opens
//   node --import tsx examples/demos/rsi-journey/console-walk.ts --browsers-path   # prints the Playwright browsers directory
//
// Browsers: Playwright installs and launches Chromium from PLAYWRIGHT_BROWSERS_PATH. When that is unset or not a
// writable directory (the rig image sets /opt/ms-playwright, which is not), the walk uses $HOME/.cache/ms-playwright.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServedRun } from "./serve-mode.ts";
import { scrubPaths, shown } from "./paths.ts";

export interface WalkOptions {
  readonly consoleRepo: string;
  readonly out: string;
  /** The journey's omega serve, and its token file (read by vite preview's proxy only). */
  readonly coreUrl: string;
  readonly tokenFile: string;
  /** The file with the operator key vite preview expects; the page's settings carry the same key. */
  readonly operatorKeyFile: string;
  /** The vite preview port of Console. */
  readonly port: number;
  /** The run ids of the v0 run and the v1 run the walk opens (from the journey's serve-mode run records). */
  readonly v0RunId: string;
  readonly v1RunId: string;
  /** PLAYWRIGHT_BROWSERS_PATH for the Chromium install and the walk (playwrightBrowsersPath). */
  readonly browsersPath: string;
}

interface Command { readonly argv: string[]; readonly env: Record<string, string> }

/** Console's Core runs page. vite preview rewrites /console to console.html; "/" is only a redirect shim to /app. */
export const CORE_RUNS_PATH = "/console#/core-runs";
/** One run's page in Console (a hash route, so goBack() returns to the list). */
export const runPath = (runId: string) => `${CORE_RUNS_PATH}/${encodeURIComponent(runId)}`;
/** The accessible name of a run's row on the Core runs page. */
export const runRowName = (runId: string) => `Open run ${runId}`;
/** The localStorage key of Console's settings. */
export const SETTINGS_KEY = "omega.console.settings";

/** Console's settings for the walk: same-origin API (vite preview's proxy), the operator key, a session, no refresh. */
export function consoleSettings(prior: Record<string, unknown>, apiKey: string, sessionToken: string, sessionOrigin: string): Record<string, unknown> {
  const session = typeof prior.sessionToken === "string" && prior.sessionToken !== "" ? prior.sessionToken : sessionToken;
  return { ...prior, baseUrl: "", apiKey, sessionToken: session, sessionOrigin, refreshSeconds: 0 };
}

/** The entry each walked run is preferred on: step 5's held-out replay of the closed-account case. */
const WALK_ENTRY = { v0: "v0.held-out.h-closed-keep", v1: "v1.held-out.h-closed-keep" } as const;

/** The v0 run and the v1 run the walk opens: the held-out h-closed-keep run of each, else the first run of that version. */
export function walkRunIds(served: readonly ServedRun[]): { v0: string; v1: string } | { missing: string } {
  const pick = (version: "v0" | "v1") =>
    (served.find((r) => r.entryId === WALK_ENTRY[version]) ?? served.find((r) => r.entryId.startsWith(`${version}.`)))?.runId;
  const v0 = pick("v0");
  const v1 = pick("v1");
  if (v0 === undefined || v1 === undefined) return { missing: [v0 === undefined ? "v0" : "", v1 === undefined ? "v1" : ""].filter(Boolean).join(" and ") };
  return { v0, v1 };
}

/** True when dir is a directory this process can write, creating it (mkdir -p) when it does not exist. */
function writableDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The Playwright browsers directory: PLAYWRIGHT_BROWSERS_PATH when it is set and writable ("0", Playwright's
 * node_modules-local install, is kept as is), else <home>/.cache/ms-playwright, created. line says which and why.
 */
export function playwrightBrowsersPath(configured: string | undefined, home: string): { path: string; line: string } {
  if (configured === "0") return { path: configured, line: "playwright browsers: PLAYWRIGHT_BROWSERS_PATH=0 (in node_modules)" };
  if (configured !== undefined && configured !== "" && writableDir(configured)) {
    return { path: configured, line: `playwright browsers: ${configured} (PLAYWRIGHT_BROWSERS_PATH)` };
  }
  const path = join(home, ".cache", "ms-playwright");
  mkdirSync(path, { recursive: true });
  const why = configured === undefined || configured === "" ? "PLAYWRIGHT_BROWSERS_PATH is unset" : `PLAYWRIGHT_BROWSERS_PATH=${configured} is not writable`;
  return { path, line: `playwright browsers: ${path} (${why})` };
}

/** Every command of the walk, with the environment each one adds. The walk's environment holds no Core token or token file. */
export function consoleWalkPlan(o: WalkOptions): { install: Command; build: Command; preview: Command; walk: Command; video: Command; walkDir: string } {
  const app = join(o.consoleRepo, "apps", "console");
  const walkDir = join(app, ".rsi-journey-walk");
  const core = { OMEGA_CORE_SERVER_URL: o.coreUrl, OMEGA_CORE_SERVER_TOKEN_FILE: o.tokenFile, OMEGA_CORE_SERVER_OPERATOR_KEY_FILE: o.operatorKeyFile };
  const results = join(o.out, "console-walk-results");
  const browsers = { PLAYWRIGHT_BROWSERS_PATH: o.browsersPath };
  return {
    install: { argv: ["pnpm", "--dir", app, "exec", "playwright", "install", "chromium"], env: browsers },
    build: { argv: ["pnpm", "--dir", app, "build"], env: core },
    preview: { argv: ["pnpm", "--dir", app, "exec", "vite", "preview", "--host", "127.0.0.1", "--port", String(o.port), "--strictPort"], env: core },
    walk: {
      argv: ["pnpm", "--dir", app, "exec", "playwright", "test", "--config", join(walkDir, "walk.config.mjs")],
      env: {
        ...browsers,
        RSI_JOURNEY_CONSOLE_URL: `http://127.0.0.1:${o.port}`,
        RSI_JOURNEY_V0_RUN: o.v0RunId,
        RSI_JOURNEY_V1_RUN: o.v1RunId,
        RSI_JOURNEY_OPERATOR_KEY_FILE: o.operatorKeyFile,
        RSI_JOURNEY_AUTH_FIXTURE: join(app, "e2e", "account-auth-fixture.ts"),
        RSI_JOURNEY_WALK_OUT: results
      }
    },
    video: {
      argv: [process.env.FFMPEG ?? "ffmpeg", "-y", "-loglevel", "error", "-i", join(results, "console-walk.webm"), "-movflags", "faststart", "-pix_fmt", "yuv420p",
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", join(o.out, "console-walk.mp4")],
      env: {}
    },
    walkDir
  };
}

/** The Playwright config: the one walk, 1440 x 900, video on, results in RSI_JOURNEY_WALK_OUT. */
export const WALK_CONFIG = `// Written by examples/demos/rsi-journey/console-walk.ts (omega-core) for one walk; removed after it.
import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  testMatch: "walk.spec.mjs",
  timeout: 180000,
  retries: 0,
  workers: 1,
  outputDir: process.env.RSI_JOURNEY_WALK_OUT,
  use: { baseURL: process.env.RSI_JOURNEY_CONSOLE_URL, viewport: { width: 1440, height: 900 }, video: { mode: "on", size: { width: 1440, height: 900 } } }
});
`;

/**
 * The walk: sign in (Console's fixture, else the same fixture inline), open /console#/core-runs, then the v0 run
 * and the v1 run by run id (the row named "Open run <id>", else the run's own hash route), each held on screen.
 */
export const WALK_SPEC = `// Written by examples/demos/rsi-journey/console-walk.ts (omega-core) for one walk; removed after it.
// Adapted from apps/console/e2e/core-runs-walk.spec.ts: the journey's runs, as Console's Core runs page shows them.
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const CORE_RUNS = ${JSON.stringify(CORE_RUNS_PATH)};
const runPath = (runId) => CORE_RUNS + "/" + encodeURIComponent(runId);
const SETTINGS_KEY = ${JSON.stringify(SETTINGS_KEY)};
// Any bearer: /auth/me is answered by the fixture's route, never by a server.
const SESSION_TOKEN = "rsi-journey-walk-session";
// The operator key vite preview reads from OMEGA_CORE_SERVER_OPERATOR_KEY_FILE. The Core token is not here: the proxy adds it.
const OPERATOR_KEY = readFileSync(process.env.RSI_JOURNEY_OPERATOR_KEY_FILE, "utf8").trim();
const OS_HTML = "<!doctype html><html><head><title>Omega OS Cockpit</title></head><body><h1>OMEGA OS COCKPIT</h1></body></html>";
const ME = {
  authenticated: true,
  user: { id: "rsi-journey-operator", email: "operator@omega.test", name: "RSI journey operator" },
  account: { id: "rsi-journey", name: "RSI journey" },
  roles: ["operator"]
};
const hold = (page, ms = 3000) => page.waitForTimeout(ms);

/** A signed-in Console: installAuthenticatedConsoleFixture from this checkout, else the same thing inline. */
async function signIn(page) {
  let how = "account-auth-fixture.ts";
  let install;
  try {
    install = (await import(pathToFileURL(process.env.RSI_JOURNEY_AUTH_FIXTURE).href)).installAuthenticatedConsoleFixture;
    if (typeof install !== "function") throw new Error("no installAuthenticatedConsoleFixture export");
  } catch (error) {
    install = undefined;
    how = "inline (" + String(error && error.message ? error.message : error).split("\\n")[0] + ")";
  }
  if (install !== undefined) {
    try {
      await install(page, { apiKey: OPERATOR_KEY });
    } catch (error) {
      // A fixture that failed partway leaves none of its routes behind: the inline fixture answers alone.
      await page.unrouteAll({ behavior: "ignoreErrors" });
      install = undefined;
      how = "inline (installAuthenticatedConsoleFixture: " + String(error && error.message ? error.message : error).split("\\n")[0] + ")";
    }
  }
  if (install === undefined) {
    await page.route("**/os", (route) => route.fulfill({ status: 200, contentType: "text/html", body: OS_HTML }));
    await page.route("**/auth/me", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ME) }));
  }
  // Registered last, so it runs last: the settings always carry this walk's operator key, same-origin, no refresh.
  await page.addInitScript(({ key, apiKey, sessionToken }) => {
    try {
      let prior = {};
      try { prior = JSON.parse(window.localStorage.getItem(key) || "{}") || {}; } catch { prior = {}; }
      const session = typeof prior.sessionToken === "string" && prior.sessionToken !== "" ? prior.sessionToken : sessionToken;
      window.localStorage.setItem(key, JSON.stringify({ ...prior, baseUrl: "", apiKey, sessionToken: session, sessionOrigin: window.location.origin, refreshSeconds: 0 }));
    } catch {
      // a frame without localStorage (about:blank)
    }
  }, { key: SETTINGS_KEY, apiKey: OPERATOR_KEY, sessionToken: SESSION_TOKEN });
  return how;
}

test("RSI journey: Core runs, one v0 run and one v1 run", async ({ page }) => {
  const how = await signIn(page);
  test.info().annotations.push({ type: "sign-in", description: how });
  process.stdout.write("console walk: signed in with " + how + "\\n");
  await page.goto(CORE_RUNS);
  await expect(page.getByRole("link", { name: "Core runs", exact: true })).toBeVisible({ timeout: 60000 });
  await hold(page);
  for (const runId of [process.env.RSI_JOURNEY_V0_RUN, process.env.RSI_JOURNEY_V1_RUN]) {
    const row = page.getByRole("row", { name: "Open run " + runId, exact: true });
    const listed = await row.waitFor({ state: "visible", timeout: 20000 }).then(() => true, () => false);
    if (listed) await row.click();
    else await page.goto(runPath(runId));
    await expect.poll(() => decodeURIComponent(page.url()), { timeout: 30000 }).toContain(runId);
    await hold(page, 5000);
    await checkEvaluation(page, runId);
    await page.goBack();
    await expect.poll(() => page.url(), { timeout: 30000 }).toMatch(/#\\/core-runs$/);
    await hold(page, 2000);
  }
  const video = page.video();
  await page.close();
  if (video) await video.saveAs(join(process.env.RSI_JOURNEY_WALK_OUT, "console-walk.webm"));
});

async function checkEvaluation(page, runId) {
  const text = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
  const matches = text.split(/\\r?\\n/).map((line) => line.trim()).filter((line) => /\\b(?:Evaluation|Passed|Did not pass)\\b/.test(line));
  const detail = matches.length > 0 ? matches.slice(0, 3).join(" | ") : "evaluation not shown by this Console build";
  test.info().annotations.push({ type: "evaluation", description: runId + ": " + detail });
  process.stdout.write("console walk: evaluation " + runId + ": " + detail + "\\n");
}
`;

function run(command: Command, cwd: string): void {
  const [bin, ...args] = command.argv;
  const result = spawnSync(bin!, args, { cwd, stdio: "inherit", env: { ...process.env, ...command.env } });
  if (result.status !== 0) throw new Error(scrubPaths(`${command.argv.slice(0, 4).join(" ")} ... exited ${result.status ?? result.signal}`));
}

async function waitFor(url: string, ms: number): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {
      // not up yet
    }
    if (Date.now() > until) throw new Error(`${url} did not answer in ${ms / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** The walk: Chromium installed, a random operator key in a temporary file (removed after), Console built, previewed and walked. */
export async function walkConsole(o: Omit<WalkOptions, "operatorKeyFile" | "browsersPath">): Promise<string> {
  if (!existsSync(join(o.consoleRepo, "apps", "console", "package.json"))) {
    throw new Error(`OMEGA_CONSOLE_REPO=${shown(o.consoleRepo)} has no apps/console: it must be an Omega Console checkout`);
  }
  // record.sh has already chosen and printed the directory; say so here only when this changes it.
  const browsers = playwrightBrowsersPath(process.env.PLAYWRIGHT_BROWSERS_PATH, homedir());
  if (browsers.path !== process.env.PLAYWRIGHT_BROWSERS_PATH) process.stderr.write(`console walk: ${scrubPaths(browsers.line)}\n`);
  const keyDir = mkdtempSync(join(tmpdir(), "omega-rsi-journey-console-"));
  const operatorKeyFile = join(keyDir, "operator-key");
  writeFileSync(operatorKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
  const plan = consoleWalkPlan({ ...o, operatorKeyFile, browsersPath: browsers.path });
  mkdirSync(plan.walkDir, { recursive: true });
  writeFileSync(join(plan.walkDir, "walk.config.mjs"), WALK_CONFIG);
  writeFileSync(join(plan.walkDir, "walk.spec.mjs"), WALK_SPEC);
  let preview: ChildProcess | undefined;
  try {
    run(plan.install, o.consoleRepo);
    run(plan.build, o.consoleRepo);
    const [bin, ...args] = plan.preview.argv;
    const started = spawn(bin!, args, { cwd: o.consoleRepo, stdio: "inherit", env: { ...process.env, ...plan.preview.env } });
    preview = started;
    // The walk must reach this preview, not whatever else answers on the port: a preview that exits fails it.
    const exited = new Promise<never>((_, reject) => started.once("exit", (code) => reject(new Error(`vite preview exited (${code}); is port ${o.port} in use?`))));
    exited.catch(() => undefined);
    await Promise.race([waitFor(`http://127.0.0.1:${o.port}/console`, 60_000), exited]);
    run(plan.walk, o.consoleRepo);
    run(plan.video, o.out);
    return join(o.out, "console-walk.mp4");
  } finally {
    preview?.kill("SIGTERM");
    rmSync(plan.walkDir, { recursive: true, force: true });
    rmSync(keyDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv[0] === "--browsers-path") {
    // record.sh: the directory it exports as PLAYWRIGHT_BROWSERS_PATH (stdout), and the line saying which (stderr).
    const browsers = playwrightBrowsersPath(process.env.PLAYWRIGHT_BROWSERS_PATH, homedir());
    // The line names the directory relative (W1c); stdout keeps the absolute path, the value record.sh exports.
    process.stderr.write(`${scrubPaths(browsers.line)}\n`);
    process.stdout.write(`${browsers.path}\n`);
    process.exit(0);
  }
  if (argv[0] === "--run-id") {
    // record.sh: the id of the v0 or the v1 run the walk opens, from the journey's runs file (demo.ts --runs-file).
    const [, version, runsFile] = argv;
    if ((version !== "v0" && version !== "v1") || runsFile === undefined) {
      process.stderr.write("usage: console-walk.ts --run-id v0|v1 <runs file>\n");
      process.exit(2);
    }
    const ids = walkRunIds(JSON.parse(readFileSync(runsFile, "utf8")) as ServedRun[]);
    if ("missing" in ids) {
      process.stderr.write(`console-walk.ts: ${shown(runsFile)} has no ${ids.missing} run\n`);
      process.exit(1);
    }
    process.stdout.write(`${ids[version]}\n`);
    process.exit(0);
  }
  const [out, coreUrl, tokenFile, v0RunId, v1RunId] = argv;
  const consoleRepo = process.env.OMEGA_CONSOLE_REPO ?? "";
  if (out === undefined || coreUrl === undefined || tokenFile === undefined || !v0RunId || !v1RunId || consoleRepo === "") {
    process.stderr.write("usage: OMEGA_CONSOLE_REPO=<console checkout> console-walk.ts <out> <serve url> <token file> <v0 run id> <v1 run id>\n");
    process.exit(2);
  }
  const port = Number(process.env.CONSOLE_PORT ?? 4173);
  const video = await walkConsole({ consoleRepo, out, coreUrl, tokenFile, port, v0RunId, v1RunId });
  process.stdout.write(`console walk: ${shown(video)}\n`);
}

/** Recorded when Console's Core run page does not expose saved evaluations yet. */
export const EVALUATION_NOT_SHOWN = "evaluation not shown by this Console build";

/**
 * Checks the rendered text of a Console Core run page for a saved evaluation line ("Evaluation", "Passed", or
 * "Did not pass"). When none is shown yet, reports EVALUATION_NOT_SHOWN so the walk does not fail.
 */
export function inspectRunEvaluationText(runId: string, pageText: string): { readonly shown: boolean; readonly line: string } {
  const matches = pageText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\b(?:Evaluation|Passed|Did not pass)\b/.test(line));
  if (matches.length > 0) {
    return { shown: true, line: `console walk: evaluation ${runId}: ${matches.slice(0, 3).join(" | ")}` };
  }
  return { shown: false, line: `console walk: evaluation ${runId}: ${EVALUATION_NOT_SHOWN}` };
}
