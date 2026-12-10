// A person's walk through tracing projects in Studio (Chromium only): clicks and typing, against the BUILT `omega dev` on a copy of the
// Studio fixture (function models, deterministic). A full-page screenshot per step at 1440x900 and 390x844, written to
// $WALK_OUT/tracing-projects/<phase>/ (default /tmp/pq-walk) (STUDIO_WALK_PHASE: "base" or "fix"; default "fix"), and a steps.json of what was seen (selectors and URLs, no page text). A step that
// the page does not offer (the BASE has no Projects link) is recorded as missing and the walk goes on, so both arms run the same script.

import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const PHASE = process.env.STUDIO_WALK_PHASE === "base" ? "base" : "fix";
const SHOTS = path.join(process.env.WALK_OUT ?? "/tmp/pq-walk", "tracing-projects", PHASE);
const SIZES = [{ tag: "1440", width: 1440, height: 900 }, { tag: "390", width: 390, height: 844 }] as const;

describe(`tracing projects walk (${PHASE})`, () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const steps: Array<{ step: string; seen: string; missing?: true }> = [];
  let count = 0;

  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    ws = await workspace(`walk-projects-${PHASE}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
  }, 120_000);
  afterAll(async () => {
    writeFileSync(path.join(SHOTS, "steps.json"), `${JSON.stringify(steps, null, 2)}\n`);
    killAllDevServers();
    await watched?.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  /** One full-page shot per width; the page goes back to 1440 for the next click. */
  async function snap(name: string, seen: string, missing = false): Promise<void> {
    count += 1;
    const slug = `${String(count).padStart(2, "0")}-${name}`;
    for (const size of SIZES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(SHOTS, `${slug}-${size.tag}.png`), fullPage: true, caret: "initial" });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    steps.push({ step: slug, seen, ...(missing ? { missing: true as const } : {}) });
  }
  const has = async (selector: string) => (await page.locator(selector).count()) > 0;
  /** What a step saw, by selector and URL only: the page's words stay in its screenshots, not in steps.json. */
  const text = async (selector: string) => `${selector} ${(await has(selector)) ? "shown" : "absent"}`;
  const body = async () => `at ${page.url().replace(/#t=[^&]*/, "")}`;
  /** Home, then its Projects link (the Studio mark goes Home from anywhere). */
  const openProjects = async () => {
    await page.locator('[data-testid="brand"]').click();
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
    await page.locator('[data-testid="projects-link"]').click();
  };
  const idle = () => page.waitForTimeout(400);

  it("walks it", async () => {
    // 1. Home: is there a way to the projects?
    const link = await has('[data-testid="projects-link"]');
    await snap("home", `Home shows a Projects link: ${link}. ${await text('[data-testid="entries-home"]')}`);

    // 2. Open the Projects page.
    if (link) await page.locator('[data-testid="projects-link"]').click(); else await page.evaluate(() => { location.hash = "#/projects"; });
    await idle();
    await snap("projects-empty", `${link ? "" : "(no link: typed #/projects) "}${await body()}`, !(await has('[data-testid="projects-page"]')));

    // 3. New project: the form.
    if (await has('[data-testid="project-new"]')) {
      await page.locator('[data-testid="project-new"]').click();
      await idle();
      await snap("new-form", `Focus on: ${await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))}. ${await text('[data-testid="project-form"]')}`);
      // 4. A bad name, said in words.
      await page.locator('[data-testid="project-name"]').fill("-oops");
      await page.locator('[data-testid="project-save"]').click();
      await idle();
      await snap("bad-name", await text('[data-testid="project-form"]'));
      // 5. A good one.
      await page.locator('[data-testid="project-name"]').fill("Support triage");
      await page.locator('[data-testid="project-description"]').fill("Tickets from the help desk");
      await page.locator('[data-testid="project-save"]').click();
      await page.waitForSelector('[data-testid="project-row"]');
      await snap("created", await text('[data-testid="projects-page"]'));
      // 6. The same name again: the problem shows once, under the Name field, not again for the whole form.
      await page.locator('[data-testid="project-new"]').click();
      await page.locator('[data-testid="project-name"]').fill("Support triage");
      await page.locator('[data-testid="project-save"]').click();
      await page.waitForSelector('[data-testid="project-name-problem"]');
      await idle();
      const duplicate = await text('[data-testid="project-name-problem"]');
      expect(duplicate).not.toBe("");
      expect(await page.locator('[data-testid="project-name-problem"]').count()).toBe(1);
      expect(await page.locator('[data-testid="project-form-problem"]').count()).toBe(0);
      // Counted on the page's own words (not the snapshot's "<selector> shown|absent" line), which stay out of steps.json.
      const problemWords = (await page.locator('[data-testid="project-form"] [data-testid="project-name-problem"]').innerText()).trim();
      expect(problemWords, "the name problem says something").not.toBe("");
      const formWords = await page.locator('[data-testid="project-form"]').innerText();
      expect(formWords.split(problemWords).length - 1, "the name problem appears once").toBe(1);
      await snap("duplicate-name", duplicate);
      await page.locator('[data-testid="project-cancel"]').click();
      await page.locator('[data-testid="project-new"]').click();
      await page.locator('[data-testid="project-name"]').fill("Nightly evals");
      await page.locator('[data-testid="project-save"]').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="project-row"]').length === 2);
    } else {
      await snap("no-way-to-make-one", "The page offers no New project action.", true);
    }

    // 7. An agent's page: the one project choice is the Project select beside Run; Run settings has none of its own.
    await page.evaluate(() => { location.hash = "#/e/router"; });
    await page.waitForSelector('[data-testid="composer-message"]');
    const picker = await has('[data-testid="project-choice"]');
    await snap("project-beside-run", `Project choice beside Run: ${picker}.`, !picker);
    if (picker) {
      await page.locator('[data-testid="project-choice"]').selectOption("Support triage");
      await snap("project-chosen", "Support triage chosen beside Run");
    }
    await page.locator('[data-testid="run-settings-open"]').click();
    await page.waitForSelector('[data-testid="run-options-sheet"]');
    const second = await has('[data-testid="option-project"]');
    await snap("run-settings", `A second project choice in Run settings: ${second}. ${await text('[data-testid="run-options-sheet"]')}`, second);
    await page.locator('[data-testid="run-options-done"]').click();
    await idle();
    // 8. Send a turn.
    await page.locator('[data-testid="composer-message"]').fill("Where is my order A-1001?");
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: 30_000 });
    await snap("turn-sent", `The note under the composer: ${await text('[data-testid="composer-note"], .composer-note, #chat-note')}`);

    // 9. The run record names the project.
    await page.locator('[data-testid="turn-menu"]').click();
    await page.getByRole("menuitem", { name: /^Run record/ }).click();
    await page.waitForSelector('[data-testid="audit-drawer"]');
    await page.waitForTimeout(600);
    const record = await has('[data-testid="run-project-link"]');
    await snap("run-record", `Project link in the run record: ${record}.`, !record);
    if (record) { await page.locator('[data-testid="drawer-close"]').click(); }
    else await page.keyboard.press("Escape");

    // 9b. The Runs sheet (reached from the ⋯ of a task tree entry): the project's name on each run, and a filter.
    await page.evaluate(() => { location.hash = "#/e/tree"; });
    await page.waitForSelector('[data-testid="run-menu"]');
    await page.locator('[data-testid="run-menu"]').click();
    await page.locator('[data-testid="run-menu-runs"]').click();
    await page.waitForSelector('[data-testid="runs-row"]');
    await page.waitForTimeout(500);
    const filter = await has('[data-testid="runs-project"]');
    await snap("runs-sheet", `Project filter in the Runs sheet: ${filter}. ${await text('.runs-sheet')}`, !filter);
    if (filter) {
      await page.locator('[data-testid="runs-project"]').selectOption({ label: "Nightly evals" });
      await page.waitForTimeout(500);
      await snap("runs-sheet-filtered", `Filtered to Nightly evals: ${await text('.runs-sheet')}`);
    }
    await page.locator('[data-testid="runs-close"]').click();
    // 10. Back on the Projects page: the count, then the project's own page.
    if (link) {
      await openProjects();
      await page.waitForSelector('[data-testid="project-row"]');
      await snap("projects-with-run", await text('[data-testid="projects-page"]'));
      await page.locator('[data-testid="project-row"]', { hasText: "Support triage" }).locator('[data-testid="project-link"]').click();
      await page.waitForSelector('[data-testid="project-run"]');
      await snap("project-page", await text('[data-testid="project-page"]'));
      await page.locator('[data-testid="project-run"] a').first().click();
      await page.waitForSelector('[data-testid="run-status"]');
      await snap("run-from-project", `Opened ${page.url().replace(/#t=[^&]*/, "")}`);
      // 11. Rename and delete.
      await openProjects();
      await page.waitForSelector('[data-testid="project-row"]');
      await page.locator('[data-testid="project-row"]', { hasText: "Support triage" }).locator('[data-testid="project-rename"]').click();
      await snap("rename-form", await text('[data-testid="project-form"]'));
      await page.locator('[data-testid="project-name"]').fill("Support desk");
      await page.locator('[data-testid="project-save"]').click();
      await page.waitForSelector('[data-testid="projects-notice"]');
      await snap("renamed", await text('[data-testid="projects-page"]'));
      await page.locator('[data-testid="project-row"]', { hasText: "Support desk" }).locator('[data-testid="project-delete"]').click();
      await page.waitForSelector('[data-testid="project-delete-confirm"]');
      await snap("delete-confirm", await text('[data-testid="project-delete-confirm"]'));
      await page.locator('[data-testid="project-delete-yes"]').click();
      await page.waitForSelector('[data-testid="projects-notice"]');
      await snap("deleted", await text('[data-testid="projects-page"]'));
      // 12. A deleted project's link says it is gone.
      await page.evaluate(() => { location.hash = "#/projects/proj_gone"; });
      await page.waitForSelector('[data-testid="project-missing"]');
      await snap("project-gone", await text('[data-testid="project-page"]'));
    } else {
      await snap("no-projects-anywhere", "No page lists projects, and a run shows none.", true);
    }
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  }, 240_000);
});
