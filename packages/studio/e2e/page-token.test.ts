// The Studio page in a real browser (Chromium, Playwright) against the BUILT `omega dev` on a copy of the
// fixture project: opened from the printed link, it takes the key out of the address bar, sends it as an
// Authorization header on every /studio/v1 request (event stream included, read with fetch), never in a URL,
// and runs the `router` entry live (the three-engine suite is packages/studio-ui/e2e). Its model is a function
// model (deterministic). Every non-loopback request is aborted and recorded; there must be none.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { linkStudioModules, WORKER_STARTUP_ENV } from "./project-node-modules.js";
import { devKeyIn } from "./dev-key-file.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const cli = path.join(repo, "packages", "cli", "dist", "index.js");
const fixture = path.join(repo, "packages", "studio", "fixtures", "studio-fixture");
const loopbackHost = (host: string) => /^(127\.\d+\.\d+\.\d+|::1|localhost)$/i.test(host.replace(/^\[|\]$/g, ""));

let dir = "";
let child: ChildProcess | undefined;
let url = "";
let link = "";
let token = "";

beforeAll(async () => {
  if (!existsSync(cli)) throw new Error(`This e2e drives the built CLI; build it first (pnpm --filter @omega/cli build): ${cli} is missing`);
  dir = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-studio-w2b-page-")));
  const project = path.join(dir, "project");
  cpSync(fixture, project, { recursive: true });
  // The node_modules layout G1 admits (project-node-modules.ts).
  linkStudioModules(project);
  const dropped = /^(OTEL_|OMEGA_TRACE|FI_)|_API_KEY$|_TOKEN$|^GOOGLE_|^VERTEX|^ANTHROPIC|^OPENAI|^GEMINI/;
  const env = {
    // The runner's own NODE_OPTIONS (a vitest heap size) is no worker startup G1 admits (project-node-modules.ts).
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !dropped.test(name) && !WORKER_STARTUP_ENV.test(name))),
    HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"), XDG_STATE_HOME: path.join(dir, "xdg-state"), GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"),
    OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off"
  };
  const started = spawn(process.execPath, [cli, "dev", "--port", "0"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
  child = started;
  let out = "";
  await new Promise<void>((resolve, reject) => {
    started.stdout!.on("data", (chunk) => {
      out += String(chunk);
      const match = out.match(/Open (http:\/\/127\.0\.0\.1:\d+)\/(?:#t=<key>)?(?=\s)/);
      if (match !== null && out.includes("Runs are kept in")) { url = match[1]!; token = devKeyIn(project); link = `${url}/#t=${token}`; resolve(); }
    });
    started.on("close", (code) => reject(new Error(`omega dev exited ${code} before listening`)));
  });
}, 60_000);

afterAll(async () => {
  child?.kill("SIGKILL");
  if (dir !== "") await rm(dir, { recursive: true, force: true });
});

describe("the Studio page with this start's key (real Chromium, built CLI, function model (deterministic))", () => {
  it("strips the key from the address bar, sends it only as a header, and streams a live run", async () => {
    const { chromium } = createRequire(path.join(repo, "packages", "browser-tools-provider", "package.json"))("playwright");
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const requests: Array<{ url: string; authorization: string | undefined }> = [];
      const elsewhere: string[] = [];
      await context.route("**/*", (route: any) => {
        const target = new URL(route.request().url());
        if (!loopbackHost(target.hostname)) { elsewhere.push(target.href); return route.abort(); }
        requests.push({ url: target.href, authorization: route.request().headers().authorization });
        return route.continue();
      });
      const page = await context.newPage();
      await page.goto(link);
      await page.waitForSelector('[data-testid="entries-home"]');
      expect(page.url()).toBe(`${url}/`);
      expect(await page.evaluate(() => window.location.hash)).toBe("");
      // Home's card and the agent's name on it both carry the entry id; the name opens the agent (lane U1).
      await page.locator('[data-testid="entry-row"][data-entry-id="router"]').click();
      await page.waitForSelector('[data-testid="studio-node"]');
      expect(await page.locator(".react-flow__node").count()).toBe(5);
      // router declares an inputSchema, so the page shows its form (W3b).
      await page.locator('[data-field="/question"]').fill("Which lane?");
      await page.locator('[data-testid="run-submit"]').click();
      await page.waitForFunction(() => document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") === "succeeded",
        undefined, { timeout: 30_000 });
      const api = requests.filter((item) => new URL(item.url).pathname.startsWith("/studio/v1/"));
      const paths = api.map((item) => new URL(item.url).pathname);
      expect(paths).toEqual(expect.arrayContaining(["/studio/v1/info", "/studio/v1/entries", "/studio/v1/entries/router/graph"]));
      expect(paths.some((item) => /^\/studio\/v1\/threads\/[^/]+\/runs$/.test(item))).toBe(true);
      expect(paths.some((item) => /^\/studio\/v1\/runs\/[^/]+\/stream$/.test(item))).toBe(true);
      expect(api.every((item) => item.authorization === `Bearer ${token}`)).toBe(true);
      expect(requests.some((item) => item.url.includes(token))).toBe(false);
      // The page asks its own server whether telemetry is on, and nothing else outside /studio/v1.
      expect([...new Set(requests.map((item) => new URL(item.url).pathname).filter((item) => item.startsWith("/api/")))]).toEqual(["/api/telemetry/status"]);
      expect(elsewhere).toEqual([]);
      // Opened without the link's key (a new tab: nothing kept), the page knows that it needs one: it asks for it, sends nothing
      // that the server would have to refuse, and runs nothing.
      const bare = await (await browser.newContext()).newPage();
      const asked: string[] = [];
      bare.on("request", (request: any) => { asked.push(new URL(request.url()).pathname); });
      await bare.goto(`${url}/`);
      // Lane U1's reconnect page (STUDIO-10X §6.1, "o" line first): press o in omega dev's terminal, or paste the link.
      await bare.waitForFunction(() => document.querySelector('[data-testid="gate"]')?.textContent?.includes(
        "Press o in the terminal running omega dev to open Studio again, or paste the link it printed here."));
      expect(await bare.locator(".react-flow__node").count()).toBe(0);
      expect(asked.filter((item) => item.startsWith("/studio/v1/"))).toEqual([]);
    } finally { await browser.close(); }
  }, 90_000);
});
