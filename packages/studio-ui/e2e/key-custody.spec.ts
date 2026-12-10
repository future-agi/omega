// Same-key connection custody in Chromium at 1440 against the BUILT `omega dev` on a copy of the Studio fixture.
//  1. Same key: the printed link opened again in a tab that holds its key changes nothing (no card, no banner, the
//     page keeps reading with that key), and a plain restart of omega dev (which keeps the project's key) brings the
//     page back by itself, with no card asking for a key on the way, every request carrying that one key.
//  2. Another key: a modal asks first and keeps keyboard focus inside. Escape keeps the connection and returns focus.
//     Nothing is sent with the other key before it is chosen. Keeping says so in a polite status, and a click on Keep
//     leaves no keyboard ring where focus goes back. A refusal keeps the connection and focuses an alert that gives the
//     reason and the next step. The alert sits between the header and the view and stays open when focus moves on;
//     its bordered Dismiss or Escape closes it. The polite status does not move the view.
// Screenshots go under the repository's ignored `.omega/proof/e2e-custody/` (STUDIO_CUSTODY_EVIDENCE overrides).

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { killAllDevServers, launchEngine, REPO, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";
import { sleep } from "./u1-support.js";

const OTHER_KEY = "Q".repeat(20) + "_-" + "z".repeat(21);
const HOME_LIVE = '[data-testid="entries-home"][data-state="ready"][data-live="true"]';
const gate = (kind: string) => `[data-testid="gate"][data-gate="${kind}"]`;

function evidenceDir(): string {
  const dir = process.env.STUDIO_CUSTODY_EVIDENCE ?? path.join(REPO, ".omega", "proof", "e2e-custody");
  mkdirSync(dir, { recursive: true });
  return dir;
}

const shot = (page: Page, name: string) => page.screenshot({ path: path.join(evidenceDir(), `${name}.png`), caret: "initial" });

async function shotPair(page: Page, name: string, check?: () => Promise<void>): Promise<void> {
  await check?.();
  await shot(page, `${name}-1440`);
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await check?.();
    await shot(page, `${name}-390`);
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
}

/** Light and dark, each at 1440 and 390 (the page follows the system theme). */
async function shotThemes(page: Page, name: string, check?: () => Promise<void>): Promise<void> {
  try {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await shotPair(page, `${name}-${theme}`, check);
    }
  } finally {
    await page.emulateMedia({ colorScheme: "light" });
  }
}

/** The Studio API requests (not the page's own assets) seen since `from`, each with the key its header carried. */
const apiSince = (watched: WatchedContext, from: number) => watched.requests.slice(from)
  .filter((item) => new URL(item.url).pathname.startsWith("/studio/"))
  .map((item) => ({ path: new URL(item.url).pathname, key: item.authorization?.replace(/^Bearer /, "") }));

/** Every gate kind the page showed since it loaded (a MutationObserver on the document, installed before the page runs). */
const gatesSeen = (page: Page) => page.evaluate(() => (window as unknown as { __gatesSeen: string[] }).__gatesSeen.slice());
/** Forgets the gates shown so far (the first load's empty "checking" page among them). */
const forgetGates = (page: Page) => page.evaluate(() => { (window as unknown as { __gatesSeen: string[] }).__gatesSeen.length = 0; });

describe("key custody in chromium at 1440 (built omega dev)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const contexts: WatchedContext[] = [];

  beforeAll(async () => {
    ws = await workspace("key-custody");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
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
    await watched.context.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __gatesSeen: string[] }).__gatesSeen = seen;
      const note = () => {
        for (const element of document.querySelectorAll('[data-testid="gate"]')) {
          const kind = element.getAttribute("data-gate") ?? "";
          if (seen[seen.length - 1] !== kind) seen.push(kind);
        }
      };
      new MutationObserver(note).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-gate"] });
    });
    return { watched, page: await watched.context.newPage() };
  }
  const clean = (watched: WatchedContext) => {
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  };
  const tabKey = (page: Page) => page.evaluate(() => window.sessionStorage.getItem("omega-studio-token"));

  it("same key: the link opened again changes nothing, and a plain restart reconnects the page by itself with no card", async () => {
    const { watched, page } = await context();
    await page.goto(dev.link);
    await page.waitForSelector(HOME_LIVE);
    expect(await page.locator('[data-testid="agent-card"]').count()).toBeGreaterThan(0);
    expect(await tabKey(page)).toBe(dev.token);
    await shot(page, "01-same-key-connected");
    await forgetGates(page);

    // The same printed link, opened in this tab's address bar (a fragment-only navigation).
    const beforeLink = watched.requests.length;
    await page.evaluate((link) => { window.location.href = link; }, dev.link);
    await page.waitForFunction(() => !window.location.hash.includes("t="));
    await sleep(1_500);
    expect(await page.locator('[data-testid="gate"]').count(), "no card or banner after the same link").toBe(0);
    await page.waitForSelector(HOME_LIVE);
    expect(await tabKey(page)).toBe(dev.token);
    const afterLink = apiSince(watched, beforeLink);
    expect(afterLink.length, "the page asked the server after the link").toBeGreaterThan(0);
    expect(afterLink.filter((item) => item.key !== dev.token), "requests after the same link carry the same key").toEqual([]);
    expect(await gatesSeen(page), "no gate at all after the same link").toEqual([]);
    await shot(page, "02-same-key-link-again-no-prompt");

    // A plain restart on the same port keeps the project's key.
    dev.child.kill("SIGTERM");
    await dev.exited;
    await page.waitForSelector(gate("unreachable"), { timeout: 6_000 });
    await shot(page, "03-same-key-server-stopped-banner");
    const beforeRestart = watched.requests.length;
    const restarted = await startDev(ws.project, ws.env, dev.port);
    expect(restarted.token, "a plain restart keeps the key").toBe(dev.token);
    dev = restarted;
    // Nothing is pressed or pasted: the page asks again every 2 s and comes back by itself.
    await page.waitForSelector('[data-testid="gate"]', { state: "detached", timeout: 15_000 });
    await page.waitForSelector(HOME_LIVE, { timeout: 15_000 });
    expect(await page.locator('[data-testid="agent-card"]').count(), "Home's data loads again").toBeGreaterThan(0);
    expect(await page.locator('[data-testid="ask-box"]').count(), "Home's actions are back").toBeGreaterThan(0);
    expect(await gatesSeen(page), "the only gate shown was the stopped banner").toEqual(["unreachable"]);
    const afterRestart = apiSince(watched, beforeRestart);
    expect(afterRestart.length).toBeGreaterThan(0);
    expect(afterRestart.filter((item) => item.key !== dev.token), "requests after the restart carry the same key").toEqual([]);
    expect(await tabKey(page)).toBe(dev.token);
    const info = await page.evaluate(async (key) => (await fetch("/studio/v1/info", { headers: { authorization: `Bearer ${key}` } })).status, dev.token);
    expect(info).toBe(200);
    await shot(page, "04-same-key-restarted-reconnected-no-prompt");
    clean(watched);
  }, 120_000);

  it("another key: the page asks first, sends nothing with it while it asks, and keeping or a refused use keeps the connection", async () => {
    const { watched, page } = await context();
    await page.goto(dev.link);
    await page.waitForSelector(HOME_LIVE);
    await shot(page, "05-different-key-before-connected");
    await forgetGates(page);
    const keyOf = (key: string | undefined) => key === dev.token ? "held" : key === OTHER_KEY ? "other" : String(key);
    const openOther = async () => {
      await page.evaluate((link) => { window.location.href = link; }, `${dev.url}/#t=${OTHER_KEY}`);
      await page.waitForFunction(() => !window.location.hash.includes("t="));
      await page.waitForSelector('[data-testid="key-offer"]', { timeout: 5_000 });
    };

    const dialog = page.getByTestId("key-offer").and(page.getByRole("alertdialog", { name: "Another key" }));
    const keep = dialog.getByRole("button", { name: "Keep this tab's key" });
    const use = dialog.getByRole("button", { name: "Use the link's key" });
    const focused = (target: ReturnType<Page["locator"]>) => target.evaluate((element) => document.activeElement === element);
    const ringed = (target: ReturnType<Page["locator"]>) => target.evaluate((element) => element.matches(":focus-visible"));
    const kept = page.getByTestId("key-offer-kept").and(page.getByRole("status"));
    const viewTop = () => page.locator(".view").evaluate((element) => element.getBoundingClientRect().top);
    const prior = page.getByTestId("theme-toggle");
    await prior.focus();
    expect(await focused(prior)).toBe(true);

    // The modal asks without sending the other key. The tab keeps its own connection.
    const before = watched.requests.length;
    await openOther();
    await sleep(1_500);
    expect(await dialog.getAttribute("aria-modal")).toBe("true");
    expect(await dialog.evaluate((element) => element.matches(":modal"))).toBe(true);
    await prior.focus();
    expect(await focused(keep), "Keep starts focused and background controls cannot take focus").toBe(true);
    expect(await page.locator('[data-testid="gate"]').count(), "no card or stopped banner").toBe(0);
    expect(await page.locator(HOME_LIVE).count(), "the page stays live on its own key while it asks").toBe(1);
    expect(apiSince(watched, before).filter((item) => item.key !== dev.token).map((item) => `${item.path} ${keyOf(item.key)}`),
      "nothing is sent with the other key while it asks").toEqual([]);
    expect(await tabKey(page), "the tab keeps its own key while it asks").toBe(dev.token);
    await shot(page, "06-different-key-asks");
    await shotPair(page, "11-key-offer-focus", async () => {
      expect(await focused(keep)).toBe(true);
      expect(await dialog.evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        return left >= 0 && right <= window.innerWidth && element.scrollWidth <= element.clientWidth;
      }), "the dialog fits the viewport").toBe(true);
      for (const button of [keep, use]) {
        const size = await button.evaluate((element) => {
          const style = getComputedStyle(element);
          return { height: parseFloat(style.height), border: parseFloat(style.borderTopWidth) };
        });
        expect(size.height).toBeGreaterThanOrEqual(44);
        expect(size.border).toBeGreaterThan(0);
      }
    });

    for (const [key, target] of [["Tab", use], ["Tab", keep], ["Shift+Tab", use], ["Shift+Tab", keep]] as const) {
      await page.keyboard.press(key);
      expect(await focused(target), `${key} cycles inside the dialog`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.waitForSelector(HOME_LIVE);
    expect(await focused(prior), "Escape restores focus to the prior control").toBe(true);
    await kept.getByText("Still using this tab's key.").waitFor();
    expect(await kept.innerText(), "Escape keeps the key and says so").toBe("Still using this tab's key.");
    expect(await tabKey(page)).toBe(dev.token);
    expect(apiSince(watched, before).filter((item) => item.key !== dev.token), "Escape keeps this key without sending the other key").toEqual([]);
    await shotPair(page, "12-key-offer-esc-kept");

    const topBefore = await viewTop();
    await openOther();
    expect(await kept.innerText(), "a new offer clears the kept status").toBe("");
    await keep.click();
    await dialog.waitFor({ state: "detached" });
    expect(await focused(prior), "Keep this tab's key also restores focus").toBe(true);
    expect(await ringed(prior), "a click on Keep leaves no keyboard ring on the control focus went back to").toBe(false);
    await kept.getByText("Still using this tab's key.").waitFor();
    await shotThemes(page, "16-kept-status", async () => {
      expect(await kept.innerText(), "Keep shows a polite status").toBe("Still using this tab's key.");
      expect(await kept.locator("span").isVisible()).toBe(true);
    });
    expect(await viewTop(), "the kept status does not move the page").toBe(topBefore);
    expect(await tabKey(page)).toBe(dev.token);
    expect(apiSince(watched, before).filter((item) => item.key !== dev.token), "keeping sends nothing with the other key").toEqual([]);
    await shot(page, "07-different-key-kept-old-connection");
    await page.reload();
    await page.waitForSelector(HOME_LIVE, { timeout: 15_000 });
    expect(await tabKey(page), "a reload reads the key the tab kept").toBe(dev.token);
    await shot(page, "08-different-key-kept-after-reload");

    // Use the new key, which this omega dev refuses: the server is asked once, and the tab stays on its own key, live.
    await forgetGates(page);
    const beforeUse = watched.requests.length;
    const ask = page.getByTestId("ask-box").first();
    await ask.focus();
    expect(await focused(ask)).toBe(true);
    await openOther();
    expect(await focused(keep)).toBe(true);
    await page.keyboard.press("Tab");
    expect(await focused(use)).toBe(true);
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await sleep(1_500);
    await page.waitForSelector(HOME_LIVE);
    const used = apiSince(watched, beforeUse).map((item) => `${item.path} ${keyOf(item.key)}`);
    expect(used, "the other key is sent only once the person uses it").toContain("/studio/v1/info other");
    expect(await gatesSeen(page), "a refused new key does not take over: no card").not.toContain("rejected");
    expect(await tabKey(page)).toBe(dev.token);
    const heldStill = await page.evaluate(async (key) => (await fetch("/studio/v1/info", { headers: { authorization: `Bearer ${key}` } })).status, dev.token);
    expect(heldStill, "the server accepts the held key").toBe(200);
    await shot(page, "09-different-key-used-refused-old-connection-kept");
    const notice = page.getByTestId("key-offer-refused").and(page.getByRole("alert"));
    await notice.waitFor({ state: "visible" });
    expect(await notice.innerText()).toContain("The link's key was refused, so Studio kept this tab's key.");
    expect(await notice.innerText(), "the notice gives the next step").toContain("open the newest link omega dev printed");
    await shotPair(page, "17-notice-own-row", async () => {
      const box = await notice.boundingBox();
      if (box === null) throw new Error("Refusal notice has no bounding box");
      const visible = page.locator('.view :is([data-testid="agent-card"], .agent-slot, h1, h2, h3):visible');
      expect(await visible.count()).toBeGreaterThan(0);
      const overlaps = await visible.evaluateAll((elements, noticeBox) => elements.filter((element) => {
        const { top, right, bottom, left } = element.getBoundingClientRect();
        return left < noticeBox.x + noticeBox.width && right > noticeBox.x
          && top < noticeBox.y + noticeBox.height && bottom > noticeBox.y;
      }).map((element) => element.getAttribute("data-testid") ?? element.className ?? element.localName), box);
      expect(overlaps, "the notice does not cover cards, slots or headings").toEqual([]);
      expect(await viewTop(), "the view starts below the notice").toBeGreaterThanOrEqual(box.y + box.height);
    });
    await shotThemes(page, "14-refused-notice-reason", async () => {
      expect(await focused(notice), "the refusal alert keeps focus").toBe(true);
      expect(await notice.evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        return left >= 0 && right <= window.innerWidth;
      }), "the notice fits the viewport").toBe(true);
    });
    await shotPair(page, "13-refused-alert", async () => {
      expect(await focused(notice), "the refusal alert receives focus").toBe(true);
    });
    const dismiss = notice.getByRole("button", { name: "Dismiss" });
    await page.keyboard.press("Tab");
    await shotPair(page, "10-different-key-refused-notice", async () => {
      expect(await focused(dismiss), "Dismiss is the next Tab stop").toBe(true);
      expect(await ringed(dismiss), "Dismiss shows the keyboard ring").toBe(true);
      const look = await dismiss.evaluate((element) => {
        const style = getComputedStyle(element);
        return { height: parseFloat(style.height), border: parseFloat(style.borderTopWidth), outline: style.outlineStyle };
      });
      expect(look.height, "Dismiss is a 44 px button").toBeGreaterThanOrEqual(44);
      expect(look.border, "Dismiss is bordered").toBeGreaterThan(0);
      expect(look.outline).toBe("solid");
    });
    await page.keyboard.press("Enter");
    await notice.waitFor({ state: "detached" });
    expect(await focused(ask), "dismissal restores focus to the prior input").toBe(true);

    const refuseOther = async () => {
      await openOther();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached" });
      await notice.waitFor({ state: "visible" });
      expect(await focused(notice)).toBe(true);
    };

    // A second refusal: Escape closes the notice and focus goes back where it was.
    await refuseOther();
    await page.keyboard.press("Escape");
    await notice.waitFor({ state: "detached" });
    expect(await focused(ask), "Escape on the notice restores focus to the prior input").toBe(true);
    expect(await tabKey(page)).toBe(dev.token);
    await shotThemes(page, "15-refused-notice-dismiss-esc", async () => {
      expect(await page.getByTestId("key-offer-refused").count()).toBe(0);
      expect(await focused(ask)).toBe(true);
    });

    await refuseOther();
    await page.keyboard.press("Tab");
    expect(await focused(dismiss)).toBe(true);
    await page.keyboard.press("Tab");
    expect(await notice.isVisible(), "Tab past Dismiss leaves the notice open").toBe(true);
    expect(await notice.evaluate((element) => {
      const active = document.activeElement;
      return active !== null && active !== document.body && !element.contains(active) && active.closest(".view") !== null;
    }), "focus moves into the view").toBe(true);
    await shot(page, "18-notice-tab-past-dismiss-open");
    // Keeping this tab's key from a later offer while the notice stays open: the kept status covers none of it.
    await openOther();
    await keep.click();
    await dialog.waitFor({ state: "detached" });
    await kept.getByText("Still using this tab's key.").waitFor();
    expect(await notice.isVisible(), "a later Keep leaves the notice open").toBe(true);
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      const [box, pill] = [await notice.boundingBox(), await kept.locator("span").boundingBox()];
      expect(box !== null && pill !== null, "the notice and the kept status both show").toBe(true);
      const apart = box!.x + box!.width <= pill!.x || pill!.x + pill!.width <= box!.x || box!.y + box!.height <= pill!.y || pill!.y + pill!.height <= box!.y;
      expect(apart, `the kept status does not cover the notice at ${size.width}`).toBe(true);
      await shot(page, `19-kept-status-beside-notice-${size.width}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await dismiss.focus();
    await page.keyboard.press("Escape");
    await notice.waitFor({ state: "detached" });
    clean(watched);
  }, 120_000);
});
