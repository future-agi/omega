// Lane U1, S1 (STUDIO-10X §6.1, §6.2 "Server stopped"): the reconnect page in Chromium, Firefox and WebKit against the
// BUILT `omega dev` on a copy of the Studio fixture.
//  1. A tab opened without the key shows the reconnect card alone (no header), with focus in the paste field. A key
//     the server refuses is said not accepted in place; text that is not a link says that; the printed link, pasted with Enter,
//     opens the route the address bar held (a pending action survives the reconnect), and the key is only ever sent as
//     a header and kept for this tab.
//  2. Through a loopback proxy that refuses connections: "Studio isn't running on this port." with the start command
//     and "open the link it prints"; once the same omega dev answers again, the page opens by itself (it asks every
//     2 s), with nothing pressed.
//  3. omega dev stopped mid-session: within 6 s a banner under the header says so and says to open the link a restart
//     prints (today's omega dev mints a new key per start, so nothing promises the page comes back by itself). Home
//     keeps its words with no action at all and nothing faded or inert; a workspace tab is not shown. On a restart (a
//     new key) each tab shows the reconnect card; the link pasted in the card brings Home back, and the printed link
//     opened in the other tab's address bar (a fragment-only navigation) is taken from the address bar and opens it.
//     That card is modal: the header and view behind it are inert and Tab stays in it. At 390 the stopped header keeps
//     only its nearest crumb (on a conversation, the conversation's; never two stubs), and the stopped workspace keeps its
//     one heading. Back (or a hash change) to Home while omega dev is stopped: a tab that showed Home keeps its words
//     with no action, a tab that never did says only that Home shows once connected; neither shows a skeleton or
//     "Starting the project worker…" (not even behind the card after a restart), and each has its heading and is axe clean.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  e2eEngines, killAllDevServers, launchEngine, loopbackProxy, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";
import { axeFindings, countControls, shoot, sleep, smallTargets } from "./u1-support.js";

const OLD_KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const gate = (kind: string) => `[data-testid="gate"][data-gate="${kind}"]`;

describe.each(e2eEngines())("U1 reconnect page in %s (built omega dev)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const contexts: WatchedContext[] = [];

  beforeAll(async () => {
    ws = await workspace(`u1-reconnect-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    for (const watched of contexts) await watched.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function context(): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    contexts.push(watched);
    return { watched, page: await watched.context.newPage() };
  }
  const clean = (watched: WatchedContext) => {
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  };
  const text = async (page: Page, selector: string) => (await page.locator(selector).textContent())?.replace(/\s+/g, " ").trim();

  it("a tab without the key: the card alone, focus in the paste field, an old key said in place, the link opens the pending route", async () => {
    const { watched, page } = await context();
    await page.goto(`${dev.url}/#/e/router`);
    await page.waitForSelector(gate("no-token"));
    expect(await page.locator(S.header).count(), "no header before the key").toBe(0);
    expect(await text(page, "#gate-title")).toBe("Studio needs the Studio key to open.");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("gate-key");
    expect(await page.locator('button[data-variant="primary"]').count()).toBe(1);
    expect(await smallTargets(page)).toEqual([]);
    expect(await axeFindings(page), "axe on the reconnect card").toEqual([]);
    const shot = await shoot(page, engine, "reconnect", watched);
    expect(shot.narrowScroll, "scrollWidth at 390").toBeLessThanOrEqual(390);
    expect(shot.narrowControls, "controls at rest at 390").toBeLessThanOrEqual(14);
    await page.locator(S.gateKey).fill("nonsense");
    await page.keyboard.press("Enter");
    expect(await text(page, '[data-testid="gate-problem"]')).toBe("That is not a Studio link or Studio key.");
    await page.locator(S.gateKey).fill(`http://127.0.0.1:${dev.port}/#t=${OLD_KEY}`);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector('[data-testid="gate-problem"]')?.textContent?.includes("not accepted"));
    expect(await text(page, '[data-testid="gate-problem"]')).toBe("That key was not accepted. Check it and paste it again.");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("gate-key");
    await page.locator(S.gateKey).fill(dev.link);
    await page.keyboard.press("Enter");
    await page.waitForSelector(S.flowNode);
    expect(await page.evaluate(() => window.location.hash)).toBe("#/e/router");
    expect(await page.locator('[data-testid="gate"]').count()).toBe(0);
    expect(watched.requests.some((item) => item.url.includes(dev.token))).toBe(false);
    expect(await page.evaluate(() => JSON.stringify(window.localStorage))).not.toContain(dev.token);
    clean(watched);
  }, 90_000);

  it("a server that does not answer: Studio isn't running on this port; it opens by itself once omega dev answers", async () => {
    const proxy = await loopbackProxy(dev.port);
    try {
      const { watched, page } = await context();
      await page.goto(`http://127.0.0.1:${proxy.port}/`);
      await page.waitForSelector(gate("no-token"));
      proxy.refuse(true);
      proxy.cut();
      await page.locator(S.gateKey).fill(dev.link);
      await page.keyboard.press("Enter");
      await page.waitForSelector(gate("unreachable"), { timeout: 10_000 });
      expect(await text(page, "#gate-title")).toBe("Studio isn't running on this port.");
      expect(await text(page, "#gate-body")).toBe("Start it in your project, then open the link it prints. Try again now");
      expect(await text(page, ".reconnect-start code")).toBe("omega dev");
      // Focus moves into the dialog (an effect, after paint: waited for, not read at once).
      await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "alertdialog", undefined, { timeout: 2_000 });
      // Nothing is pressed below: the page asks by itself every 2 s (Try again now is only for the impatient).
      expect(await text(page, '[data-testid="gate-primary"]')).toBe("Try again now");
      const shot = await shoot(page, engine, "reconnect-not-running", watched);
      expect(shot.narrowScroll, "scrollWidth at 390").toBeLessThanOrEqual(390);
      expect(shot.narrowControls, "controls at rest at 390").toBeLessThanOrEqual(14);
      proxy.refuse(false);
      const back = Date.now();
      // The next 2 s question finds it; the bound is wide for a loaded host (WebKit once took over 6 s at load 55).
      await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]', { timeout: 15_000 });
      expect(Date.now() - back).toBeLessThan(12_000);
      expect(watched.elsewhere).toEqual([]);
      expect(watched.violations).toEqual([]);
    } finally {
      await proxy.close();
    }
  }, 90_000);

  it("the computer has no network and omega dev answers again: the page comes back by itself, with no event of the browser", async () => {
    const proxy = await loopbackProxy(dev.port);
    try {
      const { page } = await context();
      await page.goto(`http://127.0.0.1:${proxy.port}/`);
      await page.waitForSelector(gate("no-token"));
      await page.locator(S.gateKey).fill(dev.link);
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
      proxy.refuse(true);
      proxy.cut();
      await page.evaluate(() => {
        Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
        window.dispatchEvent(new Event("offline"));
      });
      await page.waitForSelector(gate("offline"), { timeout: 10_000 });
      expect(await text(page, gate("offline"))).toBe("Connection lost. Reconnecting…");
      // Long enough that every request the page had under way has failed: none of them finds the server by chance.
      await sleep(5_000);
      expect(await page.locator(gate("offline")).count()).toBe(1);
      proxy.refuse(false);
      await page.waitForFunction(() => document.querySelector('[data-testid="gate"]') === null, undefined, { timeout: 15_000 });
      expect(await page.evaluate(() => window.navigator.onLine)).toBe(false);
      await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
    } finally {
      await proxy.close();
    }
  }, 90_000);

  it("omega dev stopped mid-session: a banner says the page reconnects, Home has no action and nothing faded, a workspace is not shown; " +
    "restarted with a new key, the card; the pasted link and the link opened in the address bar both bring the page back", async () => {
    const second = await startDev(ws.project, ws.env);
    const { watched, page } = await context();
    await page.goto(second.link);
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
    // A conversation, so Recent has a row.
    await page.locator('[data-testid="agent-card"][data-entry-id="router"] [data-testid="ask-box"]').fill("Where is my parcel A-1001 today?");
    await page.keyboard.press("Enter");
    await page.waitForSelector(S.flowNode);
    const threadId = decodeURIComponent(new URL(page.url()).hash.match(/^#\/t\/([^?&]+)/)![1]!);
    // The header names the agent by its label, never its id.
    await page.waitForFunction(() => document.querySelector('nav[aria-label="Breadcrumb"]')?.textContent?.includes("Router") === true);
    expect(await text(page, 'nav[aria-label="Breadcrumb"]')).not.toMatch(/\brouter\b/);
    await page.evaluate(() => { window.location.hash = "#/"; });
    await page.waitForFunction(() => document.querySelector('[data-testid="recent-row"]')?.textContent?.includes("Done") === true, undefined, { timeout: 20_000 });
    // A second tab on the agent's workspace.
    const other = await watched.context.newPage();
    await other.goto(second.link);
    await other.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
    await other.evaluate(() => { window.location.hash = "#/e/router"; });
    await other.waitForSelector(S.flowNode);
    // A third tab that never shows Home: opened on the conversation's link, with the key pasted in its card. It is in a
    // browser context of its own: each Studio tab holds two long-lived streams, and a third tab in one context finds
    // the browser's six connections to this host taken (a limit reported to the integrator, not this test's subject).
    const { watched: talkWatched, page: talk } = await context();
    await talk.goto(`${second.url}/#/t/${encodeURIComponent(threadId)}`);
    await talk.waitForSelector(gate("no-token"));
    await talk.locator(S.gateKey).fill(second.link);
    await talk.keyboard.press("Enter");
    await talk.waitForSelector(S.flowNode);
    expect(await talk.locator('[data-testid="entries-home"]').count(), "this tab never showed Home").toBe(0);

    second.child.kill("SIGTERM");
    await second.exited;
    for (const tab of [page, other, talk]) await tab.waitForSelector(gate("unreachable"), { timeout: 6_000 });
    expect(await text(page, gate("unreachable"))).toBe("omega dev stopped. Restart it; this page reconnects by itself. Try again now");
    // Home: its words, with no action at all (calm rule 5), nothing faded, nothing inert.
    const home = await page.evaluate(() => {
      const view = document.querySelector(".view")!;
      return {
        controls: [...view.querySelectorAll("a[href], button, input, select, textarea")].map((element) => element.outerHTML.slice(0, 80)),
        cards: view.querySelectorAll('[data-testid="agent-card"]').length,
        recent: [...view.querySelectorAll('[data-testid="recent-row"]')].map((row) => `${row.tagName} ${row.textContent ?? ""}`),
        // Nothing greyed: no card, row or remaining control is drawn faded.
        faded: [...view.querySelectorAll('[data-testid="agent-card"], [data-testid="recent-row"], [data-testid="home-waiting-row"], summary')]
          .filter((element) => Number(getComputedStyle(element).opacity) < 0.9 || getComputedStyle(element).filter !== "none").map((element) => element.outerHTML.slice(0, 80)),
        inert: document.querySelectorAll("[inert]").length,
        hidden: view.closest("[aria-hidden='true']") !== null
      };
    });
    expect(home.controls, "controls on Home while omega dev is stopped").toEqual([]);
    expect(home.cards).toBeGreaterThan(0);
    expect(home.recent).toEqual([expect.stringMatching(/^DIV .*Where is my parcel A-1001 today\?/)]);
    expect([home.faded, home.inert, home.hidden]).toEqual([[], 0, false]);
    // Header: places are words, not links; Help and the theme stay (header-deploy-menu.spec.ts).
    expect(await page.locator('[data-testid="header"] a[href]').count()).toBe(0);
    expect(await page.locator(S.header).locator("button").count()).toBe(2);
    expect((await countControls(page)).count).toBeLessThanOrEqual(14);
    expect(await axeFindings(page), "axe on Home while omega dev is stopped").toEqual([]);
    const shot = await shoot(page, engine, "server-stopped", watched);
    expect(shot.narrowScroll, "scrollWidth at 390").toBeLessThanOrEqual(390);
    // The workspace tab: not shown (its parts have no stopped mode), one quiet line in its place, no control but Help, the theme and Try again now.
    expect(await other.locator('[data-testid="entry-view"]').isVisible()).toBe(false);
    expect(await text(other, '[data-testid="away-view"] p')).toBe("This view shows again once the page is connected to omega dev.");
    // The page still has its one heading (read by screen readers: where this is).
    expect(await other.evaluate(() => [...document.querySelectorAll("h1")].filter((h1) => h1.getClientRects().length > 0).map((h1) => h1.textContent)))
      .toEqual(["Router"]);
    const visible = await other.evaluate(() => [...document.querySelectorAll("a[href], button, input, select, textarea, summary")]
      .filter((element) => element.getClientRects().length > 0).map((element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim()));
    expect(visible).toEqual(["Help and keyboard shortcuts (?)", "Theme: System. Change theme", "Try again now"]);
    expect(await axeFindings(other), "axe on a workspace while omega dev is stopped").toEqual([]);
    const away = await shoot(other, engine, "server-stopped-workspace", watched);
    expect(away.narrowScroll, "scrollWidth at 390").toBeLessThanOrEqual(390);
    // At 390 the header is one row beside "Not following changes": it keeps the project's crumb (cut with an ellipsis if it must,
    // its whole name its title, without the framework word) or, on a workspace, the agent's alone, whole.
    for (const [tab, crumbs] of [[other, ["Router"]], [page, ["studio-fixture"]]] as const) {
      await tab.setViewportSize({ width: 390, height: 844 });
      const shown = await tab.evaluate(() => [...document.querySelectorAll('nav[aria-label="Breadcrumb"] > :not([aria-hidden="true"])')]
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => ({ className: element.className, text: (element as HTMLElement).innerText.trim(), cut: element.scrollWidth > element.clientWidth, title: element.getAttribute("title") })));
      expect(shown.map((crumb) => crumb.text)).toEqual(crumbs);
      expect(shown.filter((crumb) => crumb.cut && crumb.className !== "crumb-project")).toEqual([]);
      expect(shown.every((crumb) => crumb.title !== null)).toBe(true);
      await tab.setViewportSize({ width: 1440, height: 900 });
    }
    // On a conversation it keeps only the conversation's crumb, never two crumbs cut to stubs ("R… / Where is pa…").
    await talk.setViewportSize({ width: 390, height: 844 });
    const talkCrumbs = await talk.evaluate(() => [...document.querySelectorAll('nav[aria-label="Breadcrumb"] > :not([aria-hidden="true"])')]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => ({ className: element.className, width: Math.round(element.getBoundingClientRect().width), title: element.getAttribute("title") })));
    expect(talkCrumbs.map((crumb) => [crumb.className, crumb.title])).toEqual([["crumb-thread", "Where is my parcel A-1001 today?"]]);
    expect(talkCrumbs.find((crumb) => crumb.className === "crumb-thread")!.width, "the conversation's crumb is not a stub").toBeGreaterThanOrEqual(96);
    await talk.setViewportSize({ width: 1440, height: 900 });

    // Back to Home while omega dev is stopped (§6.2 "Server stopped"). The tab that showed Home keeps the words it read,
    // with no action; the tab that never did says only that Home shows once connected. Neither says it is loading or
    // starting a worker it cannot see (that line would come after 2 s), and each keeps the page's one heading.
    await other.evaluate(() => { window.history.back(); });
    await other.waitForSelector('[data-testid="entries-home"][data-state="ready"][data-live="false"]', { timeout: 5_000 });
    await talk.evaluate(() => { window.location.hash = "#/"; });
    await talk.waitForSelector('[data-testid="entries-home"][data-state="away"]', { timeout: 5_000 });
    await sleep(2_500);
    for (const [tab, name] of [[other, "Home kept"], [talk, "Home never read"]] as const) {
      const shown = await tab.evaluate(() => ({
        body: document.body.innerText,
        skeleton: document.querySelectorAll('[data-testid="home-skeleton"], [data-testid="home-wait"]').length,
        h1: [...document.querySelectorAll("h1")].map((h1) => h1.textContent),
        controls: [...document.querySelectorAll(".view a[href], .view button, .view input, .view select, .view textarea")].length
      }));
      expect(shown.body, `${name}: no worker line`).not.toContain("Starting the project worker");
      expect([shown.skeleton, shown.controls], `${name}: no skeleton, no action`).toEqual([0, 0]);
      expect(shown.h1, `${name}: the page's heading`).toEqual(["Home"]);
      expect(await axeFindings(tab), `axe on ${name} while omega dev is stopped`).toEqual([]);
    }
    expect(await other.locator('[data-testid="agent-card"]').count(), "Home kept: its cards").toBeGreaterThan(0);
    expect((await text(other, '[data-testid="recent-row"]'))).toMatch(/Where is my parcel A-1001 today\?/);
    expect(await text(talk, '[data-testid="home-away"]')).toBe("Home shows again once the page is connected to omega dev.");
    await shoot(talk, engine, "server-stopped-home-unread", talkWatched);

    // A plain restart keeps the project's key (lane L5, OD-1 b); this test is about the new-key card, so it rotates it.
    const third = await startDev(ws.project, ws.env, second.port, ["--new-key"]);
    for (const tab of [page, other, talk]) await tab.waitForSelector(gate("rejected"), { timeout: 6_000 });
    // Behind the card, Home still says nothing of a worker or a load: the page cannot read until its key is pasted.
    await sleep(2_500);
    expect(await talk.evaluate(() => document.body.innerText), "behind the card").not.toContain("Starting the project worker");
    expect(await talk.locator('[data-testid="home-skeleton"], [data-testid="home-wait"]').count()).toBe(0);
    expect(await text(page, "#gate-title")).toBe("This tab lost its connection to omega dev.");
    // The card is modal over the page: the header and the view behind it are inert, and Tab and Shift+Tab stay in it.
    expect(await page.locator('[role="alertdialog"]').getAttribute("aria-modal")).toBe("true");
    expect(await page.locator('[data-testid="header"][inert]').count()).toBe(1);
    expect(await page.locator('.view[inert]').count()).toBe(1);
    await page.waitForFunction(() => document.activeElement?.id === "gate-key");
    const inCard = () => page.evaluate(() => document.activeElement?.closest('[data-testid="gate"]') !== null && document.activeElement !== document.body);
    await page.keyboard.press("Shift+Tab");
    expect(await inCard(), "Shift+Tab from the paste field").toBe(true);
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("gate-key");
    for (let step = 0; step < 4; step += 1) {
      await page.keyboard.press("Tab");
      expect(await inCard(), `Tab ${step + 1}`).toBe(true);
    }
    await page.locator(S.gateKey).focus();
    expect(await axeFindings(page), "axe on the card over a page").toEqual([]);
    await shoot(page, engine, "reconnect-over-page", watched);
    // The pasted link: Home is back, with its actions.
    await page.locator(S.gateKey).fill(third.link);
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="gate"]', { state: "detached", timeout: 10_000 });
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"][data-live="true"]');
    expect(await page.locator('[data-testid="ask-box"]').count()).toBeGreaterThan(0);
    expect(await page.locator("a.recent-row").count()).toBe(1);
    expect(await page.locator("[inert]").count()).toBe(0);
    // The printed link opened in the other tab's address bar: only the fragment changes, so the page does not load
    // again; the key is taken out of the address bar at once and used.
    await other.evaluate((link) => { window.location.href = link; }, third.link);
    await other.waitForSelector('[data-testid="gate"]', { state: "detached", timeout: 10_000 });
    await other.waitForSelector('[data-testid="entries-home"][data-state="ready"][data-live="true"]');
    expect(await other.evaluate(() => window.location.href)).not.toContain(third.token);
    expect(watched.requests.some((item) => item.url.includes(third.token))).toBe(false);
    clean(watched);
    clean(talkWatched);
    third.child.kill("SIGKILL");
  }, 200_000);
});
