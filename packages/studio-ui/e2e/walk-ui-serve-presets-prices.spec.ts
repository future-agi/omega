// A person's walk of Studio behind `omega serve` with authorization handlers, in Chromium at 1440x900 and 390x844: clicks and
// typing only, one full-page screenshot per step into walk-ui-serve-presets-prices/shots/ (the arm is WALK_ARM, base or fix).
// The built `omega serve` runs the Studio fixture project with a policy file (auth.mjs): an operator who may do everything, a
// scoped caller who sees only their own presets, a caller refused assistants:read and prices:write, and a caller who owns
// none. The caller is told apart by a header the browser context sends, the way a reverse proxy in front of serve would.
// Deterministic (the fixture's keyless function models); not a live-provider run.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { startRun, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { CLI, launchEngine, omegaDevEnv, showRunSettings, watchedContext, workspace } from "./harness.js";

const ARM = process.env.WALK_ARM ?? "fix";
const SHOTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "walk-ui-serve-presets-prices", "shots");
const POLICY = `
export const auth = {
  authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-walk-user'] === 'string' ? headers['x-walk-user'] : 'operator' }),
  auth: {
    assistants: (request) => {
      const id = request.principal.id;
      if (id === 'operator') return { allow: true };
      if (id === 'blind') return request.action === 'read' ? { allow: false, status: 403, reason: 'No preset read.' } : { allow: true };
      if (request.action === 'create') return { allow: true, metadata: { owner: id === 'ghost' ? 'somebody-else' : id } };
      return { allow: true, filter: { owner: id } };
    },
    'prices:write': (request) => request.principal.id === 'operator' ? { allow: true } : { allow: false, status: 403, reason: 'prices are read-only for you' }
  }
};
`;
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const P = { open: '[data-testid="presets-open"]:visible, [data-testid="preset-chip"]:visible', sheet: '[data-testid="preset-sheet"]', row: '[data-testid="preset-row"]', hidden: '[data-testid="preset-row-hidden"]',
  none: '[data-testid="preset-none-visible"]', problem: '[data-testid="preset-problem"]', default: '[data-testid="preset-default"]',
  search: '[data-testid="preset-search-name"]', close: '[data-testid="preset-sheet-close"]' } as const;

let serve: ChildProcess | undefined;
let url = "";
let token = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

async function api(user: string, method: string, route: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(url + route, {
    method, headers: { authorization: `Bearer ${token}`, "x-walk-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  return { status: response.status, json: text === "" ? undefined : JSON.parse(text) };
}

beforeAll(async () => {
  ws = await workspace("walk-serve");
  const manifestFile = path.join(ws.project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  writeFileSync(path.join(ws.project, "auth.mjs"), POLICY);
  const tokenFile = path.join(ws.dir, "serve-token");
  serve = spawn(process.execPath, [CLI, "serve", "--project", ws.project, "--port", "0", "--token-file", tokenFile, "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
    cwd: ws.project, env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") }), stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  serve.stderr!.on("data", (chunk) => { out += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    serve!.stdout!.on("data", (chunk) => { out += String(chunk); const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/); if (found !== null && out.includes("Studio ")) { url = found[1]!; resolve(); } });
    serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}: ${out}`)));
  });
  token = readFileSync(tokenFile, "utf8").trim();
  for (const [user, name] of [["operator", "Operator careful"], ["scoped", "Scoped fast"], ["scoped", "Scoped warm"], ["blind", "Blind terse"]] as const) {
    const made = await api(user, "POST", "/studio/v1/entries/support/presets", { name, config: { metadata: { purpose: "walk" } } });
    if (made.status !== 201 && made.status !== 200) throw new Error(`seed ${name}: ${made.status} ${JSON.stringify(made.json)}`);
  }
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const SUMMARY = '[data-testid="run-settings-summary"]';
const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1440) <= 600;

/** The chat bar is on screen: at 1440 its run settings show the Assistants opener; at 600 px and below they are one summary row
 * ("<assistant> · <model> · <project>") whose controls stay hidden until it is opened. */
async function chatBarReady(page: Page): Promise<void> {
  if (!isPhone(page)) { await showRunSettings(page); await page.locator(P.open).first().waitFor(); return; }
  await page.locator(SUMMARY).waitFor();
  expect(await page.locator(SUMMARY).getAttribute("aria-expanded"), "the phone's run settings start closed").toBe("false");
  expect(await page.locator(P.open).count(), "no assistant control shows before the summary row is opened").toBe(0);
}

/** On a phone the run settings are one summary row button; a tap opens the sheet that holds the Assistants opener. */
async function openRunSettingsSummary(page: Page): Promise<void> {
  const summary = page.locator(SUMMARY);
  await summary.waitFor();
  if (await summary.getAttribute("aria-expanded") !== "true") await summary.click();
}

/** The Support agent opens as a chat (an agent, not a graph): its settings are one click away in the chat bar (on a phone, one tap
 * on the run settings summary row and then one on the Assistants opener in the sheet it opens). */
async function openChat(page: Page): Promise<void> {
  await page.locator(S.entryRow("support")).click();
  await chatBarReady(page);
  if (isPhone(page)) {
    await openRunSettingsSummary(page);
    expect(await page.locator(SUMMARY).getAttribute("aria-expanded")).toBe("true");
  }
  await page.locator(P.open).first().waitFor();
  await page.waitForTimeout(400);
}

const VIEWPORTS = [{ name: "1440", width: 1440, height: 900 }, { name: "390", width: 390, height: 844 }] as const;

describe.each(VIEWPORTS)(`walk behind omega serve, $name wide (arm ${ARM})`, (viewport) => {
  let step = 0;
  async function shot(page: Page, name: string): Promise<void> {
    mkdirSync(SHOTS, { recursive: true });
    step += 1;
    await page.screenshot({ path: path.join(SHOTS, `${ARM}-${viewport.name}-${String(step).padStart(2, "0")}-${name}.png`), fullPage: true });
  }
  async function as(user: string) {
    const watched = await watchedContext(browser, { viewport: { width: viewport.width, height: viewport.height }, extraHTTPHeaders: { "x-walk-user": user } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (error) => console.log("PAGEERROR", user, String(error).slice(0, 300)));
    await page.goto(`${url}/#t=${token}`);
    await page.waitForSelector(S.entriesHome);
    lastPage = page; lastContext = watched.context;
    return { watched, page };
  }
  const report: Record<string, unknown> = {};
  let lastPage: Page | undefined;
  let lastContext: { close(): Promise<void> } | undefined;
  /** A step that ends in a wall is a finding at BASE (its last screen is kept and the walk goes on); at FIX it fails the walk. */
  function walkIt(name: string, body: () => Promise<void>, timeout: number): void {
    it(name, async () => {
      try { await body(); } catch (error) {
        report[`stuck: ${name}`] = String(error).split("\n")[0]!.slice(0, 300);
        if (lastPage !== undefined) await shot(lastPage, "stuck").catch(() => undefined);
        await lastContext?.close().catch(() => undefined);
        if (ARM !== "base") throw error;
      }
    }, timeout);
  }
  afterAll(() => { writeFileSync(path.join(path.dirname(SHOTS), `${ARM}-${viewport.name}-report.json`), JSON.stringify(report, null, 2)); });
  async function sheet(page: Page): Promise<void> {
    await openChat(page);
    await page.locator(P.open).first().click({ timeout: 10_000 });
    await page.waitForSelector(P.sheet);
    await page.waitForTimeout(500);
  }

  walkIt("a caller refused assistants:read opens the settings sheet", async () => {
    const { watched, page } = await as("blind");
    await shot(page, "blind-home");
    await openChat(page);
    await shot(page, "blind-entry");
    const opener = await page.locator(P.open).count();
    report.blindCanOpenSheet = opener > 0;
    expect(opener, "a way to open the settings sheet").toBeGreaterThan(0);
    await page.locator(P.open).first().click();
    await page.waitForSelector(P.sheet);
    await page.waitForTimeout(500);
    await shot(page, "blind-sheet");
    report.blindHiddenRows = await page.locator(P.hidden).count();
    report.blindRowText = await page.locator(`${P.sheet} .preset-list`).innerText();
    await page.locator(P.search).fill("");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    await shot(page, "blind-find-everywhere");
    report.blindPageErrors = watched.errors.slice();
    await watched.context.close();
  }, 120_000);

  walkIt("a scoped caller sees only their presets, and 'Use for every new turn' is explained", async () => {
    const { watched, page } = await as("scoped");
    await sheet(page);
    await shot(page, "scoped-sheet");
    const names = await page.locator(`${P.sheet} .preset-list`).innerText();
    report.scopedList = names;
    expect(names).toContain("Scoped fast");
    expect(names).not.toContain("Operator careful");
    await page.locator(P.row).filter({ hasText: "Scoped fast" }).click();
    await shot(page, "scoped-preset-detail");
    await page.locator(P.default).click();
    await page.waitForTimeout(700);
    await shot(page, "scoped-make-default");
    report.scopedDefaultMessage = (await page.locator(P.problem).count()) === 0 ? null : await page.locator(P.problem).innerText();
    await watched.context.close();
  }, 120_000);

  walkIt("a caller who owns no presets sees an empty list that says so", async () => {
    const { watched, page } = await as("nobody");
    await sheet(page);
    await shot(page, "nobody-sheet");
    report.nobodyNote = (await page.locator(P.none).count()) === 0 ? null : await page.locator(P.none).innerText();
    await watched.context.close();
  }, 120_000);

  walkIt("a caller without prices:write is refused clearly and the price stays as it was", async () => {
    // The operator keeps a price for the fixture's model (the fixture's models run here and are never "unpriced", so the page
    // offers this caller "Remove this price", not "Set a price").
    const kept = await api("operator", "PUT", `/studio/v1/prices/${encodeURIComponent("support-tools-function-deterministic")}`, { inputPerMillionUsd: 3, outputPerMillionUsd: 15 });
    expect(kept.status).toBe(200);
    const { watched, page } = await as("blind");
    // At 390 wide the map is a panel of its own, so the walk waits for the run box, not the graph.
    await page.locator(S.entryRow("support-tools")).click();
    await page.waitForTimeout(1500);
    await shot(page, "price-entry-opened");
    await page.locator(S.inputEditor).waitFor();
    await startRun(page, NOTE);
    await waitForRunStatus(page, "waiting");
    await shot(page, "price-run-waiting");
    await page.locator(S.decisionApprove).first().click();
    await waitForRunStatus(page, "succeeded");
    // At 390 wide the map is its own panel: a person taps Map first.
    if (viewport.width < 600) { await page.locator('[data-testid="map-open"]').first().click(); await page.waitForTimeout(500); }
    await page.locator('[data-testid="map-timing-toggle"]').click();
    await page.waitForSelector(S.traceSpan);
    await page.locator(`${S.traceSpan}[data-kind="model"]`).first().click();
    await page.locator('[data-testid="trace-details"]').first().waitFor();
    await shot(page, "price-call-open");
    report.priceBefore = await page.locator('[data-testid="model-price"]').first().innerText();
    await page.locator('[data-testid="model-price-remove"]').click();
    await page.waitForTimeout(700);
    await shot(page, "price-remove-refused");
    report.priceLine = await page.locator('[data-testid="model-price-line"]').first().innerText();
    report.priceAfter = await page.locator('[data-testid="model-price"]').first().innerText();
    // The refusal this page just met is listed under what the sign-in can't do, with the server's reason.
    const chip = page.locator('[data-testid="caller-chip"]');
    await chip.click();
    // The popover keeps both lists behind its "Everything you can and can't do" disclosure, closed until asked for: open it.
    await page.locator('[data-testid="caller-abilities"] > summary').click();
    await page.locator('[data-testid="caller-refused"]').waitFor();
    await shot(page, "price-chip-lists-refusal");
    report.priceChipRefusal = await page.locator('[data-testid="caller-refused"]').innerText();
    expect(report.priceChipRefusal).toMatch(/Change prices.*read-only for you/i);
    expect(await inView(page, '[data-testid="caller-popover"]'), "the popover is inside the window").toBe(true);
    await page.keyboard.press("Escape");
    report.priceStillThere = await api("operator", "GET", "/studio/v1/prices").then((answer) => JSON.stringify(answer.json).includes("support-tools-function-deterministic"));
    await watched.context.close();
  }, 180_000);

  /** The box of an element is inside the window: in view, not past an edge. */
  async function inView(page: Page, selector: string): Promise<boolean> {
    return page.locator(selector).first().evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.left >= 0 && box.right <= window.innerWidth + 0.5 && box.top >= 0 && box.bottom <= window.innerHeight + 0.5;
    });
  }

  walkIt("a save the caller's policy hides is confirmed with the reason, in view", async () => {
    const { watched, page } = await as("ghost");
    await sheet(page);
    await shot(page, "ghost-sheet-empty");
    await page.locator('[data-testid="preset-new"]').click();
    await page.locator('[data-testid="preset-name"]').fill("Night shift");
    await shot(page, "ghost-editor");
    await page.locator('[data-testid="preset-editor"] button[type="submit"]').click();
    const note = page.locator('[data-testid="preset-saved-hidden"]');
    await note.waitFor();
    await note.scrollIntoViewIfNeeded();
    await shot(page, "ghost-saved-hidden");
    report.ghostSavedNote = await note.innerText();
    expect(report.ghostSavedNote).toMatch(/^Saved\. It isn't in your view because /);
    expect(await inView(page, '[data-testid="preset-saved-hidden"]'), "the confirmation is in view").toBe(true);
    expect(await page.locator(P.none).count(), "the empty-list note gives way to the confirmation").toBe(0);
    await watched.context.close();
  }, 120_000);

  walkIt("the caller chip says who may do what, fits the window and lists a refusal", async () => {
    const { watched, page } = await as("blind");
    await page.locator(S.entryRow("support")).click();
    await chatBarReady(page);
    if (isPhone(page)) await openRunSettingsSummary(page);
    await page.locator(P.open).first().waitFor();
    if (isPhone(page)) {
      // On a phone the run settings are a sheet over the page: Done closes it before the header's chip is reached.
      await page.locator('[data-testid="run-settings-close"]').click();
      expect(await page.locator(SUMMARY).getAttribute("aria-expanded"), "Done closes the phone's run settings").toBe("false");
    }
    const chip = page.locator('[data-testid="caller-chip"]');
    await chip.waitFor();
    expect((await chip.innerText()).trim(), "the chip says the signed-in caller; an id with no display name shows bare").toBe("blind");
    await chip.click();
    const popover = page.locator('[data-testid="caller-popover"]');
    await popover.waitFor();
    await shot(page, "chip-open-nothing-refused");
    expect(await inView(page, '[data-testid="caller-popover"]'), "the popover is inside the window").toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll").toBe(true);
    report.chipPopover = await popover.innerText();
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "detached" });
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "focus returns to the chip").toBe("caller-chip");
    await watched.context.close();
  }, 120_000);
});
