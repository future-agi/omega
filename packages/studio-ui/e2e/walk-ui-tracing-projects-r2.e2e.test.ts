// Second walk of tracing projects (Chromium): the seven goals of a new user, clicks and typing only, against the BUILT `omega dev` on a copy
// of the Studio fixture. Full-page shots at 1440x900 and 390x844 go to $WALK_OUT/tracing-projects/r2/ (default /tmp/pq-walk), with steps.json of what was seen.

import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = path.join(process.env.WALK_OUT ?? "/tmp/pq-walk", "tracing-projects", "r2");
const SIZES = [{ tag: "1440", width: 1440, height: 900 }, { tag: "390", width: 390, height: 844 }] as const;

describe("tracing projects walk, second pass", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const steps: Array<{ step: string; seen: string }> = [];
  let count = 0;

  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    ws = await workspace("walk-projects-r2");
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

  async function snap(name: string, seen: string): Promise<void> {
    count += 1;
    const slug = `${String(count).padStart(2, "0")}-${name}`;
    for (const size of SIZES) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(SHOTS, `${slug}-${size.tag}.png`), fullPage: true, caret: "initial" });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    steps.push({ step: slug, seen });
  }
  const text = async (selector: string) => (await page.locator(selector).first().innerText({ timeout: 2_000 }).catch(() => "")).replace(/\s+/g, " ").trim();
  const home = async () => {
    await page.locator('[data-testid="brand"]').click();
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
  };
  const openProjects = async () => { await home(); await page.locator('[data-testid="projects-link"]').click(); await page.waitForSelector('[data-testid="projects-page"]'); };
  const send = async (message: string) => {
    await page.locator('[data-testid="composer-message"]').fill(message);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="run-status"][data-status="succeeded"]').length > 0, undefined, { timeout: 30_000 });
  };
  const chosenProject = () => page.locator('[data-testid="project-choice"]').evaluate((node) => (node as HTMLSelectElement).selectedOptions[0]?.text ?? "");
  const chooseProject = async (label: string) => {
    await page.locator('[data-testid="project-choice"]').selectOption({ label });
  };

  it("walks the seven goals", async () => {
    // 1. Create a project and correct its name.
    await openProjects();
    await page.locator('[data-testid="project-new"]').click();
    await page.locator('[data-testid="project-name"]').fill("-support");
    await page.locator('[data-testid="project-save"]').click();
    await snap("1-bad-name", await text('[data-testid="project-form"]'));
    await page.locator('[data-testid="project-name"]').fill("Support triage");
    await page.locator('[data-testid="project-description"]').fill("Tickets from the help desk");
    await page.locator('[data-testid="project-save"]').click();
    await page.waitForSelector('[data-testid="project-row"]');
    await page.locator('[data-testid="project-new"]').click();
    await page.locator('[data-testid="project-name"]').fill("Nightly evals");
    await page.locator('[data-testid="project-save"]').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="project-row"]').length === 2);
    await snap("1-created", await text('[data-testid="projects-page"]'));

    // 2. Start a run in it: the composer says where new runs go.
    await page.evaluate(() => { location.hash = "#/e/router"; });
    await page.waitForSelector('[data-testid="composer-message"]');
    await snap("2-composer-no-project", `At the composer: ${await chosenProject()}`);
    await chooseProject("Support triage");
    await snap("2-composer-with-project", `At the composer: ${await chosenProject()}. Note: ${await text('[data-testid="run-note"]')}`);
    await send("Where is my order A-1001?");
    await chooseProject("No project");
    await send("What is your returns policy?");
    await snap("2-two-runs-sent", `Choice now: ${await chosenProject()}`);

    // 3. Read a project's counts and open a run from it.
    await openProjects();
    await snap("3-projects-with-counts", await text('[data-testid="projects-page"]'));
    await page.locator('[data-testid="project-row"]', { hasText: "Support triage" }).locator('[data-testid="project-link"]').click();
    await page.waitForSelector('[data-testid="project-run"]');
    await snap("3-project-runs", await text('[data-testid="project-page"]'));
    await page.locator('[data-testid="project-run"] a').first().click();
    await page.waitForSelector('[data-testid="run-status"]');
    await snap("3-run-opened", `Opened ${page.url().replace(/#t=[^&]*/, "").replace(/thread_[\\w-]+/, "thread_…")}`);

    // 4. Filter the runs list to one project, then clear it (from a project's page, then from Home).
    await openProjects();
    await page.locator('[data-testid="project-row"]', { hasText: "Support triage" }).locator('[data-testid="project-link"]').click();
    await page.waitForSelector('[data-testid="project-show-runs"]');
    await page.locator('[data-testid="project-show-runs"]').click();
    await page.waitForSelector('[data-testid="runs-page"] [data-testid="runs-project-chip"]');
    expect(new URL(page.url()).hash).toMatch(/^#\/runs\?project=/); // the project's runs are a page with the filter in its address
    await page.waitForTimeout(400);
    await snap("4-runs-filtered-from-project", await text('[data-testid="runs-page"]'));
    await page.locator('[data-testid="runs-project-chip-clear"]').click();
    await page.waitForTimeout(500);
    await snap("4-filter-cleared", await text('[data-testid="runs-page"]'));
    expect(new URL(page.url()).hash).toBe("#/runs"); // clearing the filter writes the address of every run
    // The Runs page has no Close: Back returns to the filtered list, as a page does.
    await page.goBack();
    await page.waitForSelector('[data-testid="runs-page"] [data-testid="runs-project-chip"]');
    await home();
    await page.locator('[data-testid="runs-open"]').click();
    await page.waitForSelector('[data-testid="runs-page"] [data-testid="runs-row"]');
    await page.locator('[data-testid="runs-project"]').selectOption({ label: "Support triage" });
    await page.waitForSelector('[data-testid="runs-project-chip"]');
    await page.waitForTimeout(400);
    await snap("4-runs-from-home-filtered", await text('[data-testid="runs-page"]'));
    expect(new URL(page.url()).hash).toMatch(/^#\/runs\?project=/); // the filter picked on the page is in its address

    // 5. Delete a project and understand what happens to its runs.
    await openProjects();
    await page.locator('[data-testid="project-row"]', { hasText: "Support triage" }).locator('[data-testid="project-delete"]').click();
    await snap("5-delete-confirm", await text('[data-testid="project-delete-confirm"]'));
    await page.locator('[data-testid="project-delete-yes"]').click();
    await page.waitForSelector('[data-testid="projects-notice"]');
    await snap("5-deleted", await text('[data-testid="projects-page"]'));
    await home();
    await page.locator('[data-testid="runs-open"]').click();
    await page.waitForSelector('[data-testid="runs-page"] [data-testid="runs-row"]');
    await page.waitForTimeout(400);
    await snap("5-runs-stay", await text('[data-testid="runs-page"]'));
    expect(await text('[data-testid="runs-page"]')).not.toBe("");

    // 6. A link to a deleted project, and the way back.
    await page.evaluate(() => { location.hash = "#/projects/proj_gone"; });
    await page.waitForSelector('[data-testid="project-missing"]');
    await snap("6-deleted-project-link", await text('[data-testid="project-page"]'));
    await page.locator('[data-testid="project-back"]').click();
    await page.waitForSelector('[data-testid="projects-page"]');
    await snap("6-back-on-projects", await text('[data-testid="projects-page"]'));

    // 7. The list and a project's runs at 390 are in every shot above (each shot is taken at 1440 and at 390).
    steps.push({ step: "7-narrow", seen: "Every step has a 390x844 shot beside its 1440x900 shot." });
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  }, 300_000);
});
