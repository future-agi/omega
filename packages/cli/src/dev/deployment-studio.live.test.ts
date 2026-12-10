// VM-only retained acceptance: real omega deploy -> deployed Studio -> one browser-started run.
// Discovered by the existing CLI test:live config; no omega dev, mocks, paid model or new dependency.
// OMEGA_LIVE_DOCKER=1 OMEGA_DEPLOYMENT_STUDIO_OUT=/absolute/output/directory pnpm --filter @omega/cli test:live src/dev/deployment-studio.live.test.ts --reporter=verbose
import { execFile, type ExecFileException, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it } from "vitest";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord } from "@omega/agent-server";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = path.join(REPO, "packages/agent-server/fixtures/serve-fixture");
const CLI = path.join(REPO, "packages/cli/bin/omega.mjs");
const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAME = `studio-attached-${randomBytes(6).toString("hex")}`;
const INPUT = `Ada-${randomBytes(6).toString("hex")}`;
const names = localNames(PREFIX, NAME);

class LiveFailure extends Error {}
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new LiveFailure(code); // Never print raw CLI/browser errors, API bodies or token-bearing diffs.
}
function loadChromium() {
  // Require Playwright from the browser provider's own package directory, which declares it, rather than
  // relying on pnpm hoisting into the CLI. Vitest does not provide import.meta.resolve.
  return createRequire(path.join(REPO, "packages/browser-tools-provider/package.json"))("playwright").chromium;
}
type Browser = { close(): Promise<void> };
type BrowserRequest = { url(): string; method(): string; postDataJSON(): unknown };
type BrowserResponse = { url(): string; request(): BrowserRequest; status(): number; json(): Promise<unknown> };
type BrowserRoute = { request(): BrowserRequest; abort(): Promise<void>; continue(): Promise<void> };
type Run = { id?: string; entryId?: string; status?: string; output?: unknown };
let scratch: string | undefined;
let project: string | undefined;
let env: NodeJS.ProcessEnv | undefined;
let browser: Browser | undefined;
let namespaceEmpty = false;
let deployAttempted = false;
let deploymentCommandTimedOut = false;
let stage = "prerequisites";

function command(program: string, args: string[], timeout: number): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    // Each command owns its Linux process group. Timeout stops its CLI/Docker clients, not other jobs.
    let expired = false;
    // execFile forwards `detached` to spawn; its option type omits it.
    const options = { cwd: scratch ?? REPO, env, encoding: "utf8" as const, detached: true, maxBuffer: 1024 * 1024 };
    const child = execFile(program, args, options as ExecFileOptionsWithStringEncoding, (error: ExecFileException | null, stdout: string) => {
      clearTimeout(timer);
      if (error && child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* The owned group already exited. */ }
      }
      resolve({ code: expired ? -1 : error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout });
    });
    const timer = setTimeout(() => {
      expired = true;
      if (deployAttempted) deploymentCommandTimedOut = true;
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    }, timeout);
  });
}
async function docker(args: string[]): Promise<string> {
  const result = await command("docker", args, 20_000);
  check(result.code === 0, "DOCKER_QUERY_FAILED");
  return result.stdout.trim();
}
async function owned(kind: "container" | "image" | "volume"): Promise<string> {
  return docker([kind, "ls", ...(kind === "volume" ? [] : ["--all"]),
    "--filter", `label=${LABELS.prefix}=${PREFIX}`, "--filter", `label=${LABELS.name}=${NAME}`,
    "--format", kind === "volume" ? "{{.Name}}" : kind === "container" ? "{{.Names}}" : "{{.ID}}"]);
}
async function emptyResources(): Promise<boolean> {
  return await owned("container") === "" && await owned("image") === "" && await owned("volume") === "";
}
async function absent(file: string): Promise<boolean> {
  try { await lstat(file); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}
function bareOrigin(value: unknown): string {
  check(typeof value === "string" && /^http:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(value), "BARE_DEPLOYMENT_LOOPBACK_URL_REQUIRED");
  const url = new URL(value);
  check(Number(url.port) > 0 && !["4191", "4192"].includes(url.port), "EPHEMERAL_DEPLOYMENT_PORT_REQUIRED");
  return url.origin;
}
async function jsonGet(origin: string, pathname: string, token?: string): Promise<unknown> {
  const response = await fetch(new URL(pathname, origin), { redirect: "error", signal: AbortSignal.timeout(5_000),
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });
  check(response.status === 200, "DEPLOYMENT_GET_FAILED");
  return response.json();
}
async function healthy(origin: string): Promise<void> {
  const health = await jsonGet(origin, "/health") as { status?: string; worker?: string; deployment?: { name?: string; revision?: number } };
  check(health.status === "ok" && health.worker === "ready" && health.deployment?.name === NAME && health.deployment.revision === 1,
    "HEALTH_MUST_IDENTIFY_OWN_FIRST_REVISION");
}
async function readNewToken(returnedPath: unknown): Promise<string> {
  check(project !== undefined && deployAttempted && namespaceEmpty, "TOKEN_READ_NOT_ADMITTED");
  const target = path.join(project, ".omega", "deploy", "local", NAME, "token");
  check(returnedPath === target, "RETURNED_TOKEN_MUST_BE_OWN_NEW_TOKEN");
  let cursor = project;
  for (const part of [".omega", "deploy", "local", NAME, "token"]) {
    cursor = path.join(cursor, part);
    const info = await lstat(cursor);
    check(!info.isSymbolicLink() && (part === "token" ? info.isFile() : info.isDirectory()), "TOKEN_PATH_TYPE_OR_SYMLINK");
  }
  check(await realpath(target) === target, "TOKEN_PATH_NOT_CANONICAL");
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    check(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 1024 && (info.mode & 0o077) === 0, "TOKEN_FILE_SHAPE");
    const token = (await handle.readFile("utf8")).trim();
    check(/^[A-Za-z0-9_-]{32,256}$/.test(token), "TOKEN_VALUE_SHAPE");
    return token; // Memory only: never an argument, log, saved storage state, trace or exported artifact.
  } finally { await handle.close(); }
}
function outputText(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(outputText);
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(outputText) : [];
}

if (!LIVE) console.info("[deployment-studio.live] result=SKIPPED reason=requires_OMEGA_LIVE_DOCKER_1");

describe.skipIf(!LIVE)("Studio attached to a local Docker deployment", () => {
  afterAll(async () => {
    const failures: string[] = [];
    if (browser !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([browser.close(), new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new LiveFailure("BROWSER_CLOSE_TIMEOUT")), 10_000);
        })]);
      } catch { failures.push("BROWSER_CLOSE_FAILED"); }
      finally { if (timer !== undefined) clearTimeout(timer); }
    }
    // Always use the real CLI teardown after an admitted deployment attempt, including failed deploys.
    // Never prune a daemon or touch another deployment's namespace.
    if (deployAttempted && namespaceEmpty && project !== undefined) {
      try {
        const removed = await command(process.execPath, [CLI, "deploy", "teardown", "--local-docker",
          "--project", project, "--name", NAME, "--prefix", PREFIX, "--yes", "--json"], 120_000);
        check(removed.code === 0, "CLI_TEARDOWN_FAILED");
        const report = JSON.parse(removed.stdout) as { keptData?: boolean };
        check(report.keptData === false, "TEARDOWN_RETAINED_DATA");
        check(await emptyResources(), "OWN_DOCKER_RESOURCES_REMAIN");
        check(readLocalRecord(project, NAME) === undefined && await absent(path.join(project, ".omega/deploy/local", NAME)),
          "OWN_RECORD_OR_TOKEN_DIRECTORY_REMAINS");
      } catch { failures.push("SCOPED_TEARDOWN_UNVERIFIED_DISPOSE_VM"); }
    }
    // Docker's daemon can outlive a killed build client. Even an empty cleanup snapshot is not enough
    // to reuse this VM after a command timeout; retain scratch privately and require VM disposal.
    if (deploymentCommandTimedOut) failures.push("DEPLOYMENT_COMMAND_TIMEOUT_DISPOSE_VM");
    if (scratch !== undefined && failures.length === 0) {
      try { await rm(scratch, { recursive: true, force: true }); } catch { failures.push("OWN_SCRATCH_REMOVE_FAILED"); }
    }
    console.info(`[deployment-studio.live] cleanup=${failures.length === 0 ? "PASSED" : "FAILED_DISPOSE_VM"}`);
    check(failures.length === 0, failures.join(";"));
  }, 240_000);

  it("lists the deployed entry and completes one Studio-started run on that deployment", async (context) => {
    let skipRequested = false;
    const skip = (reason: string) => {
      console.info(`[deployment-studio.live] result=SKIPPED reason=${reason}`);
      skipRequested = true;
      context.skip();
    };
    // No Docker/browser probe on a Mac, even if somebody exports the opt-in accidentally.
    if (process.platform !== "linux") { skip("requires_isolated_linux_vm"); return; }
    try {
      check(!process.env.DEBUG && !process.env.PWDEBUG, "BROWSER_DEBUG_LOGGING_MUST_BE_OFF");
      check(!process.env.DOCKER_HOST || process.env.DOCKER_HOST === "unix:///var/run/docker.sock", "LOCAL_DOCKER_SOCKET_REQUIRED");
      check(!process.env.DOCKER_CONTEXT || process.env.DOCKER_CONTEXT === "default", "DEFAULT_DOCKER_CONTEXT_REQUIRED");
      scratch = await realpath(await mkdtemp(path.join(tmpdir(), "omega-attached-studio-")));
      const home = path.join(scratch, "home");
      await mkdir(home, { mode: 0o700 });
      env = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: home, TMPDIR: scratch,
        LANG: "C", LC_ALL: "C", CI: "1", NO_COLOR: "1", OMEGA_FI_TRACING: "off", OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_HOME: path.join(home, "omega"), DOCKER_HOST: "unix:///var/run/docker.sock", DOCKER_CONFIG: path.join(home, "docker"),
        XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache") };
      stage = "prerequisites_docker";
      const info = await command("docker", ["info", "--format", "{{.OSType}}"], 20_000);
      if (info.code !== 0 || info.stdout.trim() !== "linux") { skip("docker_unavailable"); return; }
      stage = "prerequisites_load_playwright";
      const chromium = loadChromium(); // Missing workspace dependency/build is an error, not a browser skip.
      const executablePath = process.env.OMEGA_DEPLOYMENT_STUDIO_CHROMIUM ?? chromium.executablePath();
      try { await access(executablePath, constants.X_OK); }
      catch { skip("chromium_unavailable_set_OMEGA_DEPLOYMENT_STUDIO_CHROMIUM"); return; }
      stage = "prerequisites_output";
      const out = process.env.OMEGA_DEPLOYMENT_STUDIO_OUT;
      check(typeof out === "string" && path.isAbsolute(out), "ABSOLUTE_SCREENSHOT_OUTPUT_REQUIRED");
      await mkdir(out, { recursive: true });
      const screenshot = path.join(out, "deployment-studio.png");
      check(await absent(screenshot), "SCREENSHOT_OUTPUT_ALREADY_EXISTS");
      // Launch before deploying; an installed but broken browser fails rather than masquerading as a skip.
      stage = "prerequisites_browser_launch";
      const launched = await chromium.launch({ headless: true, executablePath, env, timeout: 30_000 });
      browser = launched;

      stage = "fixture";
      project = path.join(scratch, "project");
      await mkdir(path.join(project, "entries"), { recursive: true });
      // Only these two public fixture files are copied: no recursive copy, env-probe or credential inputs.
      const manifest = JSON.parse(await readFile(path.join(FIXTURE, "omega.studio.json"), "utf8")) as { entries: Array<{ id: string }> };
      const greet = manifest.entries.find((entry) => entry.id === "greet");
      check(greet !== undefined, "GREET_FIXTURE_ENTRY_REQUIRED");
      await writeFile(path.join(project, "omega.studio.json"), JSON.stringify({ name: NAME, entries: [greet] }));
      await copyFile(path.join(FIXTURE, "entries/greet.ts"), path.join(project, "entries/greet.ts"));
      await writeFile(path.join(project, "package.json"), JSON.stringify({ private: true, type: "module", dependencies: { "@omega/core": "0.0.1" } }));
      const coreSlot = path.join(project, "node_modules/@omega/core");
      await mkdir(path.dirname(coreSlot), { recursive: true });
      await symlink(await realpath(path.join(REPO, "packages/core")), coreSlot, "dir");
      check(await absent(path.join(project, ".omega")), "NEW_PROJECT_STATE_REQUIRED");
      check(await emptyResources(), "UNIQUE_DEPLOYMENT_NAMESPACE_NOT_EMPTY");
      namespaceEmpty = true;

      stage = "deploy";
      deployAttempted = true;
      const deployed = await command(process.execPath, [CLI, "deploy", "--local-docker", "--project", project,
        "--name", NAME, "--prefix", PREFIX, "--rebuild-runtime", "--json"], 12 * 60_000);
      check(deployed.code === 0, "REAL_CLI_DEPLOY_FAILED");
      const result = JSON.parse(deployed.stdout) as { name?: string; revision?: number; url?: string; studioUrl?: string; tokenFile?: string };
      const origin = bareOrigin(result.url);
      check(result.name === NAME && result.revision === 1 && result.studioUrl === `${origin}/`, "DEPLOYED_STUDIO_URL_OR_IDENTITY_MISMATCH");
      await healthy(origin);
      check(await owned("container") === names.container(1) && await owned("volume") === names.volume, "OWN_FIRST_REVISION_RESOURCES_REQUIRED");
      const token = await readNewToken(result.tokenFile);

      stage = "deployed-studio";
      const session = await launched.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: "block", acceptDownloads: false });
      let runPosts = 0;
      let badRunInput = false;
      let unexpectedRequest = false;
      let sendClicked = false;
      let pageErrors = 0;
      await session.routeWebSocket("**/*", (socket: { close(): void }) => { socket.close(); });
      await session.route("**/*", async (route: BrowserRoute) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin || url.username || url.password || request.url().includes(token)) {
          unexpectedRequest = true; await route.abort(); return;
        }
        if (request.method() === "POST" && url.pathname.startsWith("/studio/v1/") && url.pathname.endsWith("/runs")) {
          runPosts += 1;
          const body = request.postDataJSON() as { input?: { name?: string } } | null;
          badRunInput ||= body?.input?.name !== INPUT;
          if (!sendClicked || runPosts !== 1) { unexpectedRequest = true; await route.abort(); return; }
        }
        await route.continue(); // No fulfill/mocks: every admitted request reaches the deployed server.
      });
      const page = await session.newPage();
      page.setDefaultTimeout(30_000);
      page.on("pageerror", () => { pageErrors += 1; });
      // Existing Studio fragment handoff: never transmitted to HTTP; assert Studio consumes it before evidence.
      await page.goto(`${result.studioUrl}#t=${token}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForURL((url: URL) => url.hash === "", { timeout: 30_000 });
      check(page.url() === result.studioUrl, "PAGE_MUST_BE_DEPLOYMENTS_OWN_STUDIO_URL");
      const card = page.getByRole("article", { name: "Greet", exact: true });
      await card.waitFor({ state: "visible" });
      check(await card.count() === 1, "EXACT_DEPLOYED_ENTRY_CARD_REQUIRED");
      await card.getByRole("textbox", { name: "Ask Greet", exact: true }).fill(INPUT);
      const startedPromise = page.waitForResponse((response: BrowserResponse) => {
        const url = new URL(response.url());
        return url.origin === origin && url.pathname.startsWith("/studio/v1/") && url.pathname.endsWith("/runs") && response.request().method() === "POST";
      }, { timeout: 30_000 });
      // Attach a rejection handler immediately: a failed click must not leave an unhandled waiter.
      void startedPromise.catch(() => undefined);
      sendClicked = true;
      await card.getByRole("button", { name: "Send to Greet", exact: true }).click();
      const started = await startedPromise as BrowserResponse;
      check(started.status() >= 200 && started.status() < 300, "UI_RUN_POST_NOT_ACCEPTED");
      const accepted = await started.json() as Run;
      check(typeof accepted.id === "string" && /^[A-Za-z0-9_-]+$/.test(accepted.id), "UI_RUN_ID_REQUIRED");
      stage = "completed-run";
      let run: Run = accepted;
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        run = await jsonGet(origin, `/studio/v1/runs/${encodeURIComponent(accepted.id)}`, token) as Run;
        if (["succeeded", "failed", "cancelled"].includes(run.status ?? "")) break;
        await delay(250);
      }
      check(run.id === accepted.id && run.entryId === "greet" && run.status === "succeeded", "UI_STARTED_RUN_MUST_SUCCEED_ON_DEPLOYED_RUNTIME");
      check(outputText(run.output).some((text) => text.startsWith("Hello, ") && text.includes(INPUT)), "DETERMINISTIC_GREET_OUTPUT_REQUIRED");
      // Do not accept an API-only success: the actual Studio main view must show the answer and completion.
      // Completion wording/role is the only unpinned UI detail; the writer REPORT records this uncertainty.
      const main = page.getByRole("main");
      await main.getByText(new RegExp(`Hello, [\\s\\S]*${INPUT}`)).first().waitFor({ state: "visible" });
      await main.getByText(/^(Completed|Succeeded|Done)$/i).first().waitFor({ state: "visible" });
      check(runPosts === 1 && !badRunInput && !unexpectedRequest && pageErrors === 0, "ONE_REAL_UI_RUN_WITHOUT_UNEXPECTED_REQUESTS_REQUIRED");
      await healthy(origin);
      const current = new URL(page.url());
      check(current.origin === origin && current.search === "" && !page.url().includes(token), "PAGE_LEFT_DEPLOYMENT_OR_EXPOSED_TOKEN");
      check(!(await page.locator("body").innerText()).includes(token), "TOKEN_VISIBLE_IN_PAGE");
      await page.screenshot({ path: screenshot, fullPage: true, animations: "disabled", mask: [page.locator("input, textarea")] });
      console.info("[deployment-studio.live] result=PASSED entry=listed run=succeeded output=deterministic screenshot=saved");
    } catch (error) {
      // Preserve Vitest's dynamic skip signal; every post-prerequisite failure remains a failure.
      if (skipRequested) throw error;
      // Error class only (never the message text, which may carry paths or token-bearing output).
      const kind = error instanceof Error ? error.name.replace(/[^A-Za-z]/g, "").slice(0, 40) : "Unknown";
      throw new LiveFailure(error instanceof LiveFailure ? error.message : `LIVE_FAILURE_STAGE_${stage.toUpperCase()}_${kind}`);
    }
  }, 20 * 60_000);
});
