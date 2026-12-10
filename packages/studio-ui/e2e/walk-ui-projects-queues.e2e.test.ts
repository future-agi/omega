// Walk of the composed Studio UI (Chromium): tracing projects and review queues together, as a new user, clicks and typing only
// (one keyboard shortcut family: the 1-5 score keys). The BUILT `omega dev` on a copy of the Studio fixture. Every step is shot
// full page, each walk once at 1440x900 and once on a phone (390x844, touch), into walk-ui-projects-queues/NN-<goal>-<size>.png, with
// steps.json of what was seen.
// Evidence class: deterministic fixture agent, built dev server, real Chromium. Non-loopback requests and CSP violations fail the walk.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { killAllDevServers, launchEngine, showRunSettings, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = path.join(process.env.WALK_OUT ?? "/tmp/pq-walk", "projects-queues");
const SIZES = [{ tag: "1440", width: 1440, height: 900 }, { tag: "390", width: 390, height: 844 }] as const;
const steps: Array<{ step: string; seen: string }> = [];
let count = 0;
/** Where each walk's shot numbers start, so a step has one number at both sizes. */
const BASE = { projects: 0, queues: 19 } as const;

describe("projects and review queues, walked as a new user", () => {
  let browser: Browser;
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let watched: WatchedContext;
  let page: Page;
  let size: (typeof SIZES)[number] = SIZES[0];
  const overflow: string[] = [];

  beforeAll(() => { rmSync(SHOTS, { recursive: true, force: true }); mkdirSync(SHOTS, { recursive: true }); });
  /** A fresh dev server on a copy of the fixture, and a fresh page, for each of the two walks. */
  async function begin(name: string, at: (typeof SIZES)[number], base: number): Promise<void> {
    await end();
    size = at; count = base; overflow.length = 0;
    ws = await workspace(`${name}-${at.tag}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width: at.width, height: at.height }, ...(at.tag === "390" ? { hasTouch: true, isMobile: true } : {}) });
    page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
  }
  async function end(): Promise<void> {
    killAllDevServers();
    await watched?.context.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    ws = undefined as never;
  }
  afterAll(async () => {
    writeFileSync(path.join(SHOTS, "steps.json"), `${JSON.stringify(steps, null, 2)}\n`);
    await end();
  });

  const text = async (selector: string | Locator) => ((await (typeof selector === "string" ? page.locator(selector) : selector).first().innerText({ timeout: 2_000 }).catch(() => "")).replace(/\s+/g, " ").trim());
  const tid = (id: string) => page.locator(`[data-testid="${id}"]`);
  const dialog = (name: string) => page.getByRole("dialog", { name, exact: true });
  /** The header's Runs link opens the Runs page (#/runs); its title becomes "Runs in <project>" while it is filtered. */
  const runsPage = () => tid("runs-page");
  async function openRuns(): Promise<Locator> {
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await (await place("runs-open")).click();
    await page.waitForFunction(() => location.hash.startsWith("#/runs"));
    const runs = runsPage();
    await runs.waitFor();
    await expect.poll(() => text(runs.getByTestId("runs-title"))).toMatch(/^Runs( in .*)?$/);
    return runs;
  }
  const note = (step: string, seen: string) => steps.push({ step, seen });

  /** One of the header's places, from its menu on a phone (where Projects, Runs and Review are one menu button). */
  async function place(id: string): Promise<Locator> {
    if (await tid("header-menu").isVisible() && await tid("header-menu").getAttribute("aria-expanded") !== "true") await tid("header-menu").click();
    return tid(id);
  }
  /** The header offers Projects, Runs and Review, all inside the viewport (on a phone, the one menu button that holds them). */
  async function headerLinks(slug: string): Promise<void> {
    const phone = await tid("header-menu").isVisible();
    for (const id of phone ? ["header-menu"] : ["projects-link", "runs-open", "review-open"]) {
      const box = await tid(id).first().boundingBox();
      expect(box, `${slug}: header ${id} visible`).not.toBeNull();
      expect(box!.x + box!.width, `${slug}: ${id} inside the viewport`).toBeLessThanOrEqual(size.width + 1);
    }
  }
  /** One full-page shot at the size under walk; the sideways overflow (page wider than the screen) and any control outside the screen are recorded. */
  async function snap(name: string, seen: string, options: { header?: boolean } = {}): Promise<void> {
    count += 1;
    const slug = `${String(count).padStart(2, "0")}-${name}`;
    if (options.header !== false) await headerLinks(slug);
    await page.waitForTimeout(200);
    // A phone widens its layout viewport to fit wide content, so the page is measured against the size under walk.
    const wide = await page.evaluate((width) => Math.max(document.documentElement.scrollWidth, window.innerWidth) - width, size.width);
    overflow.push(`${slug}: ${wide}px`);
    const beyond = wide <= 0 ? [] : await page.evaluate((width) => [...document.querySelectorAll("body *")]
      .filter((el) => { const box = el.getBoundingClientRect(); return box.width > 0 && box.right > width + 1 && el.children.length === 0; })
      .slice(0, 4).map((el) => `${el.tagName.toLowerCase()}.${String(el.getAttribute("class") ?? "").slice(0, 30)}[${el.getAttribute("data-testid") ?? (el.textContent ?? "").trim().slice(0, 16)}] right ${Math.round(el.getBoundingClientRect().right)}`), size.width);
    await page.screenshot({ path: path.join(SHOTS, `${slug}-${size.tag}.png`), fullPage: true, caret: "initial" });
    note(`${slug}-${size.tag}`, `${seen} [sideways overflow ${wide}px${beyond.length === 0 ? "" : `; beyond the screen: ${beyond.join(", ")}`}]`);
  }

  /** Runs page rows: first input line as the title, relative time, agent name once, no thread ids; the row menu holds Delete run. */
  async function checkRunRows(sheet: Locator, slug: string): Promise<string[]> {
    const rows = await sheet.getByTestId("runs-row").allInnerTexts();
    for (const row of rows) {
      const one = row.replace(/\s+/g, " ");
      expect(one, `${slug}: no thread id`).not.toMatch(/thread_|thr_[0-9a-f]/i);
      expect(one, `${slug}: no raw ISO time`).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
      expect(one, `${slug}: relative time`).toMatch(/(just now|\d+ (s|sec|min|m|h|d)\w* ago|ago)/i);
      // The agent by its display name ("Support"), once; the row's assistant line ("Support's own assistant") is not the agent column.
      expect((one.match(/\bsupport ·/gi) ?? []).length, `${slug}: agent named once in "${one}"`).toBe(1);
    }
    expect(await sheet.getByRole("button", { name: "Delete run" }).count(), `${slug}: Delete run only behind the row menu`).toBe(0);
    return rows.map((row) => row.replace(/\s+/g, " "));
  }

  async function chat(): Promise<void> {
    await page.evaluate(() => { location.hash = "#/e/support"; });
    await page.waitForSelector('[data-testid="chat-input"]');
  }
  async function send(message: string): Promise<void> {
    const before = await page.locator('[data-testid="chat-message"][data-role="agent"]').count();
    await tid("chat-input").fill(message);
    await tid("chat-send").click();
    await expect.poll(() => page.locator('[data-testid="chat-message"][data-role="agent"]').count(), { timeout: 30_000 }).toBeGreaterThan(before);
    await expect.poll(() => tid("chat-stop").count(), { timeout: 30_000 }).toBe(0);
  }
  /** Picks the chat's project in the Run settings bar; on a phone the bar is one summary row that opens the controls as a sheet. */
  async function chooseProject(label: string): Promise<void> {
    const summary = tid("run-settings-summary");
    const folded = await summary.isVisible();
    if (folded) {
      expect(await tid("chat-project").isVisible(), "on a phone the project control waits behind the summary row").toBe(false);
    }
    await showRunSettings(page);
    if (folded) {
      if (await summary.getAttribute("aria-expanded") !== "true") await summary.click();
      await expect.poll(() => summary.getAttribute("aria-expanded")).toBe("true");
    }
    await tid("chat-project").selectOption({ label });
    if (folded) {
      await tid("run-settings-close").click();
      await expect.poll(() => summary.getAttribute("aria-expanded")).toBe("false");
      expect(await text(summary), "the summary row names the chosen project").toContain(label);
    }
  }
  async function finish(): Promise<void> {
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    expect(overflow.filter((line) => !line.endsWith(": 0px")), "steps where the page scrolls sideways").toEqual([]);
  }

  for (const at of SIZES) it(`walks the tracing projects goals at ${at.tag}`, async () => {
    await begin("walk-projects", at, BASE.projects);
    // 1. Create and rename a project.
    await snap("home", `Home header: ${await text('[data-testid="header"]')}. Entries: ${await text('[data-testid="entries-home"]')}`);
    await (await place("projects-link")).click();
    await page.waitForSelector('[data-testid="projects-page"]');
    await snap("projects-empty", await text('[data-testid="projects-page"]'));
    await tid("project-new").click();
    await page.locator('[data-testid="project-name"]').pressSequentially("-support");
    await snap("project-bad-name", await text('[data-testid="project-form"]'));
    await page.locator('[data-testid="project-name"]').fill("Support triage");
    await page.locator('[data-testid="project-description"]').fill("Tickets from the help desk");
    await tid("project-save").click();
    await page.waitForSelector('[data-testid="project-row"]');
    await tid("project-new").click();
    await page.locator('[data-testid="project-name"]').fill("Nightly evals");
    await tid("project-save").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="project-row"]').length === 2);
    await snap("project-created", await text('[data-testid="projects-page"]'));
    await page.locator('[data-testid="project-row"]', { hasText: "Nightly evals" }).locator('[data-testid="project-rename"]').click();
    await page.locator('[data-testid="project-name"]').fill("Nightly checks");
    await tid("project-save").click();
    await page.locator('[data-testid="project-row"]', { hasText: "Nightly checks" }).waitFor();
    expect(await page.locator('[data-testid="project-row"]', { hasText: "Nightly evals" }).count()).toBe(0);
    await snap("project-renamed", await text('[data-testid="projects-page"]'));

    // 2. Send runs, one into the project.
    await chat();
    await snap("composer-no-project", `Chat bar: ${await text('[data-testid="chat-bar"]')}`);
    await chooseProject("Support triage");
    await snap("composer-with-project", `Chat bar: ${await text('[data-testid="chat-bar"]')}`);
    await send("Where is my order 1001?\nIt was due on Monday.");
    await chooseProject("No project");
    await send("What is your returns policy?");
    await snap("two-runs-sent", `Chat bar now: ${await text('[data-testid="chat-bar"]')}`);

    // 3. Counts, then open a run from its project.
    await (await place("projects-link")).click();
    await page.waitForSelector('[data-testid="project-row"]');
    await snap("project-counts", await text('[data-testid="projects-page"]'));
    await page.locator('[data-testid="project-row"]', { hasText: "Support triage" }).locator('[data-testid="project-link"]').click();
    await page.waitForSelector('[data-testid="project-run"]');
    expect(await page.locator('[data-testid="project-run"]').count(), "one run in the project").toBe(1);
    await snap("project-runs", await text('[data-testid="project-page"]'));
    await page.locator('[data-testid="project-run"] a').first().click();
    await page.waitForSelector('[data-testid="chat-view"] [data-testid="chat-message"]');
    await snap("run-opened-from-project", `Opened ${page.url().replace(/#t=[^&]*/, "")}. ${await text('[data-testid="run-project"]')}`);

    // 4. Runs page filtered by the project; clear the chip.
    const runs = await openRuns();
    await runs.getByTestId("runs-row").first().waitFor();
    await page.waitForTimeout(400);
    const all = await checkRunRows(runs, "runs unfiltered");
    expect(all.length).toBe(2);
    await snap("runs-page", all.join(" | "));
    await runs.getByTestId("runs-project").selectOption({ label: "Support triage" });
    await runs.getByTestId("runs-project-chip").waitFor();
    expect(page.url(), "the project filter is in the Runs page's address").toMatch(/#\/runs\?(.*&)?project=/);
    await expect.poll(() => runs.getByTestId("runs-row").count()).toBe(1);
    await snap("runs-filtered", `${await text(runs.getByTestId("runs-project-chip"))} | ${(await checkRunRows(runs, "runs filtered")).join(" | ")}`);
    await runs.getByTestId("runs-project-chip-clear").click();
    await expect.poll(() => runs.getByTestId("runs-row").count()).toBe(2);
    expect(await runs.getByTestId("runs-project-chip").count()).toBe(0);
    await snap("runs-chip-cleared", await text(runs));

    // 5. Delete a project (its runs stay).
    await (await place("projects-link")).click();
    await page.waitForSelector('[data-testid="project-row"]');
    await page.locator('[data-testid="project-row"]', { hasText: "Support triage" }).locator('[data-testid="project-delete"]').click();
    await snap("project-delete-confirm", await text('[data-testid="project-delete-confirm"]'));
    await tid("project-delete-yes").click();
    await page.waitForSelector('[data-testid="projects-notice"]');
    await snap("project-deleted", await text('[data-testid="projects-page"]'));
    await openRuns();
    await runs.getByTestId("runs-row").first().waitFor();
    await page.waitForTimeout(400);
    expect(await runs.getByTestId("runs-row").count(), "runs stay after the project is deleted").toBe(2);
    await snap("runs-after-project-delete", await text(runs));

    // 6. The deleted project's link and screen, and the way back.
    await page.goBack();
    await page.evaluate(() => { location.hash = "#/projects/proj_gone"; });
    await page.waitForSelector('[data-testid="project-missing"]');
    await snap("deleted-project-link", await text('[data-testid="project-page"]'));
    await tid("project-back").click();
    await page.waitForSelector('[data-testid="projects-page"]');
    await page.waitForSelector('[data-testid="project-row"]');
    await snap("back-on-projects", await text('[data-testid="projects-page"]'));
    await finish();
  }, 300_000);

  for (const at of SIZES) it(`walks the review queue goals at ${at.tag}`, async () => {
    await begin("walk-queues", at, BASE.queues);
    // Four runs of the support agent.
    await chat();
    await send("Where is my order 2001?\nPlease check it today.");
    await send("Can I change my address?");
    await send("What is your returns policy?");
    await send("Do you ship abroad?");

    // 1. Create a queue and say what to rate.
    await (await place("review-open")).click();
    const review = dialog("Review");
    await review.getByText("No review queues.").waitFor();
    await snap("review-empty", await text(review), { header: false });
    await review.getByTestId("queues-new").click();
    await review.getByTestId("queue-name").fill("answer-check");
    await review.getByTestId("queue-description").fill("Support answers to check");
    await review.getByTestId("queue-instructions").fill("Read the question and the answer. Rate how helpful it is.");
    await review.getByTestId("criterion-label").first().fill("Helpful");
    await review.getByTestId("criterion-scale").first().selectOption("1-5");
    await snap("queue-form", await text(review), { header: false });
    await review.getByTestId("queue-create").click();
    await review.getByTestId("queues-row").filter({ hasText: "answer-check" }).waitFor();
    await snap("queue-created", await text(review), { header: false });
    await review.getByTestId("queues-close").click();

    // 2. Add runs, twice (the second has one already in the queue).
    const runs = await openRuns();
    await runs.getByTestId("runs-row").first().waitFor();
    await page.waitForTimeout(400);
    expect(await runs.getByTestId("runs-row").count()).toBe(4);
    await snap("runs-before-add", (await checkRunRows(runs, "queues runs")).join(" | "));
    await runs.getByTestId("run-actions").first().click();
    expect(await runs.getByRole("menu", { name: "Run actions" }).getByRole("menuitem").allInnerTexts(), "Add to review queue and Delete run sit behind the row menu").toEqual(["Add to review queue…", "Delete run"]);
    await snap("runs-row-menu", await text(runs.getByRole("menu", { name: "Run actions" })));
    await runs.getByTestId("run-actions").first().click();
    const ticks = runs.getByTestId("runs-select");
    await ticks.nth(0).check();
    await ticks.nth(1).check();
    await runs.getByTestId("aq-select").waitFor();
    await snap("runs-ticked", await text(runs.getByTestId("runs-add-selected")));
    await runs.getByTestId("aq-add").click();
    await runs.getByTestId("runs-notice").waitFor();
    /** The notice says what was added, and offers Start reviewing the queue it went into. */
    const said = async () => `${await text(runs.getByTestId("runs-notice").locator("span"))} | ${await text(runs.getByTestId("runs-notice-review"))}`;
    const first = await said();
    expect(first).toBe("Added 2 to answer-check. | Start reviewing");
    await expect.poll(() => runs.getByTestId("runs-queued").count()).toBe(2);
    await snap("runs-added", `${first} | marks: ${(await runs.getByTestId("runs-queued").allInnerTexts()).join(", ")}`);
    await ticks.nth(0).check();
    await ticks.nth(2).check();
    await runs.getByTestId("aq-add").click();
    await expect.poll(said).not.toBe(first);
    const second = await said();
    expect(second).toBe("Added 1 to answer-check. 1 was already in it. | Start reviewing");
    await snap("runs-added-again", `${second} | marks: ${(await runs.getByTestId("runs-queued").allInnerTexts()).join(", ")}`);

    // 3. Review with a score and a note for the team.
    await (await place("review-open")).click();
    await review.getByTestId("queues-row").filter({ hasText: "answer-check" }).getByTestId("queue-review").click();
    await review.getByTestId("reviewer-claim").click();
    await review.getByTestId("reviewer-run").waitFor();
    await review.getByTestId("reviewer-input").waitFor();
    const readInput = await text(review.getByTestId("reviewer-input"));
    const readOutput = await text(review.getByTestId("reviewer-output"));
    expect(readInput, "input as messages, not JSON").not.toMatch(/[{}\[\]]"?|"role"/);
    expect(readOutput, "output as words, not JSON").not.toMatch(/^\s*[{[]/);
    expect(await review.getByTestId("reviewer-raw-input").count(), "raw JSON only behind Raw").toBe(1);
    expect(await review.getByTestId("reviewer-raw-input").evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
    await snap("reviewer-run", `Input: ${readInput} | Output: ${readOutput} | ${await text(review.getByTestId("reviewer-hint"))}`, { header: false });
    await review.getByTestId("reviewer-raw-input").locator("summary").click();
    await snap("reviewer-raw-open", await text(review.getByTestId("reviewer-raw-input")), { header: false });
    await page.keyboard.press("4");
    expect(await review.getByTestId("reviewer-step").nth(3).isChecked(), "the 4 key sets the score").toBe(true);
    await review.getByTestId("reviewer-note").fill("Answer is right but the tone is cold.");
    await snap("reviewer-scored", `${await text(review.getByTestId("reviewer-hint"))}`, { header: false });
    await review.getByTestId("reviewer-done").click();
    await expect.poll(() => text(review.getByTestId("reviewer-session"))).toContain("1");
    await review.getByTestId("reviewer-run").waitFor();

    // 4. Skip a run and find it again; the list must not cover the run's details.
    await review.getByTestId("reviewer-skip").click();
    await review.getByTestId("reviewer-skipped-toggle").waitFor();
    await review.getByTestId("reviewer-skipped-toggle").click();
    await review.getByTestId("reviewer-skipped-list").waitFor();
    await snap("reviewer-skipped-list", `${await text(review.getByTestId("reviewer-skipped-toggle"))} | ${await text(review.getByTestId("reviewer-skipped-list"))}`, { header: false });
    const covered = await page.evaluate(() => {
      const a = document.querySelector('[data-testid="reviewer-skipped-list"]')?.getBoundingClientRect();
      const b = document.querySelector('[data-testid="reviewer-run"]')?.getBoundingClientRect();
      if (a === undefined || b === undefined) return false;
      return a.top < b.bottom && b.top < a.bottom && a.left < b.right && b.left < a.right;
    });
    expect(covered, `${size.tag}: the skipped list does not cover the run's details`).toBe(false);
    await review.getByTestId("reviewer-review-skipped").first().click();
    await review.getByTestId("reviewer-run").waitFor();
    await review.getByTestId("reviewer-up").first().click().catch(() => undefined);
    await review.getByTestId("reviewer-step").nth(4).check();
    await review.getByTestId("reviewer-note").first().fill("Good answer.").catch(() => undefined);
    await review.getByTestId("reviewer-done").click();
    await expect.poll(() => text(review.getByTestId("reviewer-session"))).toContain("2");
    await snap("reviewer-after-second", await text(review), { header: false });
    await review.getByTestId("reviewer-back").click();
    await review.getByTestId("queues-row").filter({ hasText: "answer-check" }).waitFor();
    await snap("review-list-counts", await text(review), { header: false });
    await review.getByTestId("queues-close").click();

    // 5. The feedback on the run: the review card in Chat, then Run record > Feedback.
    await openRuns();
    await runs.getByTestId("runs-row").filter({ hasText: "ship abroad" }).click();
    await page.waitForSelector('[data-testid="chat-view"] [data-testid="chat-message"]');
    const card = page.getByRole("complementary", { name: "Review" });
    await card.waitFor({ timeout: 10_000 });
    await page.waitForTimeout(600);
    expect(await card.isVisible(), "the review card stays in the Chat view").toBe(true);
    await card.scrollIntoViewIfNeeded();
    await snap("review-card-in-chat", `${await text(card)}`);
    // The Chat view has no Run record entry: it opens from the graph's turn menu.
    await tid("mode-graph").click();
    await tid("turn-menu").last().waitFor();
    await page.waitForTimeout(1_500);
    await tid("turn-menu").last().click();
    await page.getByTestId("turn-action-record").waitFor();
    await snap("turn-menu-open", `Turn menu: ${await text('[role="menu"]')}`);
    await page.getByTestId("turn-action-record").click();
    const record = tid("audit-drawer");
    await record.waitFor();
    await page.waitForTimeout(800);
    await snap("run-record-feedback", await text(record.getByRole("region", { name: "Feedback" })), { header: false });
    await page.keyboard.press("Escape");

    // 6. Delete the queue (it still holds waiting runs): one confirm.
    await (await place("review-open")).click();
    const row = review.getByTestId("queues-row").filter({ hasText: "answer-check" });
    await row.getByTestId("queue-delete").click();
    const words = await text(row.getByRole("group", { name: "Confirm delete" }));
    await snap("queue-delete-confirm", words, { header: false });
    await row.getByTestId("queue-delete-confirm").click();
    await row.waitFor({ state: "detached" });
    await review.getByText("No review queues.").waitFor();
    await snap("queue-deleted", await text(review), { header: false });
    await review.getByTestId("queues-close").click();
    await openRuns();
    await runs.getByTestId("runs-row").first().waitFor();
    await page.waitForTimeout(400);
    expect(await runs.getByTestId("runs-queued").count(), "no queue marks after the queue is deleted").toBe(0);
    await snap("runs-after-queue-delete", await text(runs));

    // 7. The Chat/Graph toggle against the answer, with the review card shown (at 390 it must not overlap).
    await chat();
    await page.locator('[data-testid="chat-message"]').first().waitFor().catch(() => undefined);
    const overlap = await page.evaluate(() => {
      const toggle = document.querySelector('[data-testid="mode-toggle"]')?.getBoundingClientRect();
      if (toggle === undefined) return "no toggle";
      for (const el of document.querySelectorAll('[data-testid="chat-message"], [data-testid="chat-empty"]')) {
        const box = el.getBoundingClientRect();
        if (box.width > 0 && box.top < toggle.bottom && box.bottom > toggle.top && box.left < toggle.right && box.right > toggle.left) return "overlaps a message";
      }
      return "clear";
    });
    note(`toggle-${size.tag}`, `Chat/Graph toggle against the messages: ${overlap}`);
    expect(overlap).toBe("clear");
    await snap("chat-toggle", `Chat view: ${await text('[data-testid="mode-toggle"]')}`);
    await finish();
  }, 400_000);
});
