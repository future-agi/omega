// Helpers for the Monitor sheet's browser specs. For monitor.spec.ts: the run analytics answers it serves in place of
// the server's (the protocol fixture and variants cut from it, each one a valid wire answer the page's client accepts),
// and, for its one case without the capability, a GET info with "run-analytics" taken out of the real answer (omega dev
// lists it). For monitor-seeded.spec.ts: the dev seed that writes runs into a project's store before omega dev starts,
// and a route that passes each analytics request to the real server, recording its answer, and holds, fails or refuses
// one when the spec asks. Then the read-only checks both make of the sheet (targets too short to tap, axe findings,
// where screenshots go). Nothing here changes the page but the emulated colour scheme, which the axe check puts back.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Page, Route } from "playwright";
import { STUDIO_RUN_ANALYTICS_MAX_GROUPS, type StudioRunAnalytics, type StudioRunAnalyticsSlice } from "@omega/studio-protocol";
import { REPO } from "./harness.js";

export const SHEET = '[data-testid="monitor-sheet"]';
export const OPEN = '[data-testid="monitor-open"]';
export const CHART_IDS = ["runs", "errors", "latency", "tokens", "cost", "feedback"] as const;
export const LOADING_WORDS = "Reading run analytics…";
export const TRUNCATED_WORDS = "Only the newest 5,000 runs in this window were read, so the earliest buckets are undercounted; narrow the range to see all of them.";
export const GROUPS_CUT_WORDS = "The breakdown is incomplete. The server keeps the 100 groups with the most runs per bucket, so smaller groups were left out of 1 bucket.";
export const ERROR_WORDS = "Monitor could not read run analytics.";
export const GROUPS_CUT_NOTE = (buckets: string) =>
  `The server keeps the ${STUDIO_RUN_ANALYTICS_MAX_GROUPS} groups with the most runs in each bucket; ${buckets} ${buckets === "1" ? "bucket" : "buckets"} had more, so these rows leave some groups out.`;
export const UNREADABLE_WORDS = (runs: number) => runs === 1
  ? "1 run's totals could not be read, so it counts in Runs and Error rate but not in Latency, Tokens or Cost."
  : `${runs.toLocaleString("en-US")} runs' totals could not be read, so they count in Runs and Error rate but not in Latency, Tokens or Cost.`;
export const FEEDBACK_NOTE = "A yes/no score counts as 1 or 0 in the mean.";
/** A deployment's refusal (omega serve: agent-server serve/auth/actions.ts SERVE_RUN_ANALYTICS_REASON) and the sheet's words for it. */
export const SERVE_REFUSAL = { status: 403, code: "forbidden", message: "Run analytics needs a runs:read filter or a getRunAnalytics handler." } as const;
export const DEPLOYMENT_REFUSAL_WORDS = "You don't have access to run analytics on this deployment. Ask its owner to allow it.";

/** Where the Monitor screenshots go (STUDIO_E2E_ARTIFACTS overrides), named <prefix>-<width>-<state>.png. */
export function shotsDir(): string {
  const dir = process.env.STUDIO_E2E_ARTIFACTS ?? path.join(REPO, ".omega", "ome42", "shots");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Screenshots the viewport as it is. caret "initial": Playwright's caret hiding injects a style the page's CSP refuses. */
export async function shot(page: Page, width: number, state: string, prefix = "monitor"): Promise<string> {
  const file = path.join(shotsDir(), `${prefix}-${width}-${state}.png`);
  await page.screenshot({ path: file, caret: "initial" });
  return file;
}

/**
 * Screenshots the sheet a screenful at a time, as monitor-<width>-<state>-<n>.png from 1, scrolling the sheet (it
 * scrolls itself) by a viewport less a strip of overlap (and less a title row that stays at the top), so everything
 * below the first screen is looked at too. The sheet is put back at its top afterwards.
 */
export async function shotPages(page: Page, width: number, state: string, selector = SHEET): Promise<number> {
  const { scrollHeight, clientHeight, stuck } = await page.locator(selector).evaluate((element) => {
    // A title row that stays at the top (the phone sheet's) covers that much of each screenful.
    const head = element.querySelector<HTMLElement>('[data-testid="monitor-head"]');
    const stuck = head !== null && getComputedStyle(head).position === "sticky" ? head.getBoundingClientRect().height : 0;
    return { scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, stuck };
  });
  const step = Math.max(200, clientHeight - 80 - stuck);
  let shots = 0;
  for (let top = 0; ; top += step) {
    await page.locator(selector).evaluate((element, to) => { element.scrollTop = to; }, top);
    await page.waitForTimeout(60);
    await shot(page, width, `${state}-${++shots}`);
    if (top + clientHeight >= scrollHeight) break;
  }
  await page.locator(selector).evaluate((element) => { element.scrollTop = 0; });
  return shots;
}

const FIXTURE = path.join(REPO, "packages", "studio-protocol", "fixtures", "run-analytics.json");
/** A fresh copy of the protocol fixture: 2 runs over 2 day buckets by entry, one unpriced call, 2 feedback keys. */
export const fixture = (): StudioRunAnalytics => JSON.parse(readFileSync(FIXTURE, "utf8")) as StudioRunAnalytics;

const emptySlice = (): StudioRunAnalyticsSlice => ({
  runs: 0, statuses: { succeeded: 0, failed: 0, waiting: 0, running: 0, paused: 0, interrupted: 0, cancelled: 0, queued: 0, refused: 0 }, finished: 0, errors: 0,
  errorRate: null, latency: { timed: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null }, tokens: { input: 0, output: 0, reasoning: 0, total: 0 },
  cost: { usd: null, pricedCalls: 0, unpricedCalls: 0, unpriced: [] }, feedback: [], feedbackKeysCut: false
});

/** The variants the sheet has a state or notice for, each cut from the fixture. */
export const VARIANTS = {
  ready: fixture,
  empty: (): StudioRunAnalytics => {
    const data = fixture();
    return { ...data, read: 0, total: emptySlice(),
      buckets: data.buckets.map((bucket) => ({ ...bucket, total: emptySlice(), groups: [], groupsCut: false })) };
  },
  groupsCut: (): StudioRunAnalytics => {
    const data = fixture();
    return { ...data, buckets: data.buckets.map((bucket, index) => index === 0 ? { ...bucket, groupsCut: true } : bucket) };
  },
  truncated: (): StudioRunAnalytics => ({ ...fixture(), truncated: true, read: 5000, unreadable: 3 })
} as const;

/** What an analytics request is answered with: a body (200), or a refusal with a status and the server's error body. */
export type Answer =
  | { readonly kind: "data"; readonly data: StudioRunAnalytics; readonly delayMs?: number }
  | { readonly kind: "refuse"; readonly status: number; readonly code: string; readonly message: string; readonly details?: Record<string, unknown> };

export interface MonitorRoutes {
  /** Every analytics request the page made, in order (its URL and Authorization header). */
  readonly asked: Array<{ readonly url: URL; readonly authorization: string | undefined }>;
  /** How many GET info answers had the capability taken out. */
  readonly infoPatched: () => number;
  /** The answer for the next analytics requests (each request takes the head of the queue; the last answer stays). */
  answer(...answers: Answer[]): void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Routes `page`'s run analytics requests (answered from the queue set with `answer`; the fixture by default) and, when
 * `capability` is false, its GET info: the real answer with "run-analytics" taken out of its capabilities.
 */
export async function routeMonitor(page: Page, capability = true): Promise<MonitorRoutes> {
  const asked: Array<{ url: URL; authorization: string | undefined }> = [];
  let patched = 0;
  let queue: Answer[] = [{ kind: "data", data: fixture() }];
  if (!capability) {
    await page.route("**/studio/v1/info*", async (route: Route) => {
      const real = await route.fetch();
      const body = await real.json() as { capabilities?: string[] };
      const capabilities = (body.capabilities ?? []).filter((item) => item !== "run-analytics");
      patched++;
      await route.fulfill({ response: real, json: { ...body, capabilities } });
    });
  }
  await page.route("**/studio/v1/runs/analytics*", async (route: Route) => {
    const request = route.request();
    asked.push({ url: new URL(request.url()), authorization: request.headers().authorization });
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (next.kind === "refuse") {
      await route.fulfill({ status: next.status, json: { error: { code: next.code, message: next.message, ...(next.details ? { details: next.details } : {}) } } });
      return;
    }
    if (next.delayMs) await sleep(next.delayMs);
    await route.fulfill({ status: 200, json: next.data, headers: { "cache-control": "no-store" } }).catch(() => undefined);
  });
  return { asked, infoPatched: () => patched, answer: (...answers) => { queue = answers; } };
}

/** The sheet's buttons, selects and inputs. */
export const SHEET_TARGETS = `${SHEET} button, ${SHEET} select, ${SHEET} input`;

/**
 * Visible elements matching `selector` shorter than `min` px (visually hidden ones aside), as "tag name height". A
 * checkbox or radio inside a <label> is measured by its label, since a tap anywhere on the label works it.
 */
export function shortTargets(page: Page, min: number, selector = SHEET_TARGETS): Promise<string[]> {
  return page.evaluate(({ within, least }) => {
    const target = (element: Element) => element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")
      ? element.closest("label") ?? element : element;
    return [...document.querySelectorAll(within)]
      .filter((element) => {
        const box = target(element).getBoundingClientRect();
        const style = getComputedStyle(element);
        if (box.width <= 1 || box.height <= 1 || style.visibility === "hidden" || style.display === "none") return false;
        if (element.closest(".sr-only") !== null || element.closest("[inert]") !== null) return false;
        return box.height < least - 0.5;
      })
      .map((element) => `${element.tagName.toLowerCase()} ${(element.getAttribute("data-testid") ?? element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 30)} ${Math.round(target(element).getBoundingClientRect().height)}px`);
  }, { within: selector, least: min });
}

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

/** axe's serious and critical findings inside the sheet, in light and dark. */
export async function axeSheet(page: Page): Promise<string[]> {
  const found: string[] = [];
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForTimeout(120);
    await page.evaluate(AXE);
    const violations = await page.evaluate(async (selector) => {
      const axe = (window as unknown as { axe: { run(context: object, options: object): Promise<{ violations: any[] }> } }).axe;
      const result = await axe.run({ include: [[selector]] }, { resultTypes: ["violations"] });
      return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
        .map((item) => `${item.impact} ${item.id}: ${item.nodes.map((node: { target: string[] }) => node.target.join(" ")).join(" | ")}`);
    }, SHEET);
    found.push(...violations.map((item) => `${theme}: ${item}`));
  }
  await page.emulateMedia({ colorScheme: "light" });
  return found;
}

const SEED_SCRIPT = path.join(REPO, "packages", "studio", "scripts", "dev-seed-runs.mjs");

/**
 * Writes made-up runs into `project`'s dev store (.omega/studio/studio.sqlite, where omega dev keeps runs) with the
 * studio package's dev seed (src/dev/seed-runs.ts), before omega dev opens it. Returns the seed's own summary line.
 */
export function seedRuns(project: string, env: NodeJS.ProcessEnv, options: {
  readonly until: string; readonly days: number; readonly runs: number; readonly entries?: readonly string[];
}): string {
  const args = [SEED_SCRIPT, "--store", path.join(project, ".omega", "studio", "studio.sqlite"), "--until", options.until,
    "--days", String(options.days), "--runs", String(options.runs), ...(options.entries ? ["--entries", options.entries.join(",")] : [])];
  return execFileSync(process.execPath, args, { cwd: project, env: { ...env, OMEGA_STUDIO_DEV_SEED: "1" }, encoding: "utf8" }).trim();
}

/** What the route does with one analytics request: pass it to the server, hold the server's answer, fail it, or refuse it. */
export type Pass =
  | { readonly kind: "real" }
  | { readonly kind: "hold"; readonly release: Promise<void> }
  | { readonly kind: "fail" }
  | { readonly kind: "refuse" };

export interface RealAnalytics {
  /** Every analytics request the page made, in order (its URL and Authorization header). */
  readonly asked: Array<{ readonly url: URL; readonly authorization: string | undefined }>;
  /** Every answer the server gave, in order (the query asked, the status and the parsed body). */
  readonly answers: Array<{ readonly url: URL; readonly status: number; readonly body: StudioRunAnalytics }>;
  /** What the next analytics requests get, one each in order; once used up, each request goes to the server as asked. */
  next(...passes: Pass[]): void;
}

/** A 500 in Studio's error body shape (studio http/reply.ts answers an unexpected failure with code run_failed). */
const FAILED = { error: { code: "run_failed", message: "The analytics read failed (made by the e2e spec)." } };

/**
 * Routes `page`'s run analytics requests to the real server (route.fetch), recording each answer, and passes the
 * server's answer on as it came. A "hold" pass keeps the real answer back till the spec releases it; "fail" answers 500 and
 * "refuse" answers a deployment's 403 (SERVE_REFUSAL) without asking the server.
 */
export async function routeRealAnalytics(page: Page): Promise<RealAnalytics> {
  const asked: RealAnalytics["asked"] = [];
  const answers: RealAnalytics["answers"] = [];
  let queue: Pass[] = [];
  await page.route("**/studio/v1/runs/analytics*", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    asked.push({ url, authorization: request.headers().authorization });
    const pass = queue.shift() ?? { kind: "real" };
    if (pass.kind === "fail") { await route.fulfill({ status: 500, json: FAILED }).catch(() => undefined); return; }
    if (pass.kind === "refuse") {
      await route.fulfill({ status: SERVE_REFUSAL.status, json: { error: { code: SERVE_REFUSAL.code, message: SERVE_REFUSAL.message } } }).catch(() => undefined);
      return;
    }
    let real: Awaited<ReturnType<Route["fetch"]>>;
    // A request the page gave up on (it asked again first) has no answer to pass on.
    try { real = await route.fetch(); } catch { return; }
    const body = await real.json() as StudioRunAnalytics;
    answers.push({ url, status: real.status(), body });
    if (pass.kind === "hold") await pass.release;
    await route.fulfill({ response: real, json: body }).catch(() => undefined);
  });
  return { asked, answers, next: (...passes) => { queue = passes; } };
}
