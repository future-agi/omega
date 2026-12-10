// On a phone the deployment's controls are the ☰ menu's last items, and the caller chip's popover is a page of its own that Back
// closes. At 390 x 844 (touch), as the viewer (every write refused with a 403 reason): the ☰ menu ends with a "Deployment" heading
// and the labelled items Deploy, Schedules and "Stop or resume this server"; Deploy and Stop are off in the one refused style
// (aria-disabled, the not-allowed cursor) with their reason in words on a line of their own under the label, Schedules opens; and the
// header's own Deploy and Schedules are not drawn in the row. The popover pushes one history entry: the browser's Back closes it and
// leaves the page where it was (same hash), and its Close removes the entry again, so the next Back is not spent on nothing. At
// 1440 x 900, as the editor (Ada Lovelace): the popover holds no Deploy, Schedules or Stop control (they left it for the header),
// and the header shows Deploy. Chromium, the built `omega serve` running the Studio fixture project with a policy file that names
// both callers; deterministic (keyless function models, nothing is run or deployed).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const VIEWER_KEY = "sk-vera-0003";
const EDITOR_KEY = "sk-ada-0003";
const POLICY = `
const users = {
  "Bearer ${VIEWER_KEY}": { kind: "user", id: "u_vera", attributes: { name: "Vera Viewer", role: "viewer" } },
  "Bearer ${EDITOR_KEY}": { kind: "user", id: "u_ada", attributes: { name: "Ada Lovelace", role: "editor" } }
};
export const auth = {
  authenticate: ({ headers }) => (typeof headers.authorization === "string" ? users[headers.authorization] : undefined),
  auth: {
    "*": (request) => {
      if (["read", "search", "stream"].includes(request.action)) return { allow: true };
      if (request.principal?.id === "u_vera") return { allow: false, status: 403, reason: "Viewers can look but not change anything. Ask a project editor." };
      if (request.action === "delete") return { allow: false, status: 403, reason: "Only project admins can delete." };
      return { allow: true };
    }
  }
};
`;

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("caller-r7-phone");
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
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

/** Signs in with `key` through the link's fragment and waits for Home with its header settled (Schedules shows once listed). */
async function signIn(page: Page, key: string): Promise<void> {
  await page.goto(`${url}/#t=${key}`);
  await page.waitForSelector('[data-testid="caller-chip"]');
  await page.waitForSelector('[data-testid="header"] .header-schedules', { state: "attached" });
}

/** Whether the current history entry is the one the caller popover pushed. */
const popoverEntry = (page: Page) => page.evaluate(() => {
  const state: unknown = window.history.state;
  return typeof state === "object" && state !== null && Object.hasOwn(state, "omegaPanel");
});

/**
 * Opens the caller chip's popover. On a phone (`pushes`) it also waits for the history entry the popover pushes after its first
 * paint, so a Back that follows closes the popover and not the page; a wide screen need not push one, so nothing is waited for there.
 */
async function openPopover(page: Page, pushes: boolean): Promise<void> {
  await page.locator('[data-testid="caller-chip"]').click();
  await page.waitForSelector('[data-testid="caller-popover"]');
  if (pushes) await page.waitForFunction(() => {
    const state: unknown = window.history.state;
    return typeof state === "object" && state !== null && Object.hasOwn(state, "omegaPanel");
  });
}

/** A ☰ Deployment item's label, its reason (or null), and whether the reason starts on a line under the label. */
async function item(page: Page, action: "deploy" | "schedules" | "stop") {
  return page.locator(`[data-testid="header-menu-${action}"]`).evaluate((element) => {
    // A refused item's reason is the line under it, outside the button (out of its name), and describes it.
    const described = element.getAttribute("aria-describedby");
    const note = described === null ? null : document.getElementById(described);
    const label = document.createRange();
    label.setStart(element.firstChild!, 0); label.setEnd(element.firstChild!, (element.firstChild!.textContent ?? "").length);
    const box = element.getBoundingClientRect();
    return {
      label: element.firstChild?.textContent ?? "", disabled: element.getAttribute("aria-disabled"), cursor: getComputedStyle(element).cursor,
      note: note?.textContent ?? null, ownLine: note === null ? null : note.getBoundingClientRect().top >= label.getBoundingClientRect().bottom - 1,
      shown: box.width > 0 && box.height > 0
    };
  });
}

describe("the deployment's controls and the caller popover on a phone", () => {
  it("at 390 x 844, the viewer's ☰ menu ends with a Deployment heading and labelled Deploy, Schedules and Stop items, refused ones with their reason on its own line", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await signIn(page, VIEWER_KEY);
      // The header's own deployment buttons leave the row on a phone: the ☰ menu's items stand in for them.
      expect(await page.locator('[data-testid="header-deploy"]').isVisible(), "the header's Deploy is not in the phone's row").toBe(false);
      expect(await page.locator('[data-testid="header"] .header-schedules').isVisible(), "the header's Schedules is not in the phone's row").toBe(false);
      expect(await page.locator('[data-testid="header-stop"]').isVisible(), "the header's Stop or resume is not in the phone's row").toBe(false);
      await page.locator('[data-testid="header-menu"]').click();
      const group = page.locator('[data-testid="header-menu-deployment"]');
      await group.waitFor();
      expect(await group.isVisible()).toBe(true);
      // The heading's words as written (the stylesheet draws them in capitals, which innerText would report), and the group named by it.
      expect((await group.locator(".header-places-head").textContent())?.trim()).toBe("Deployment");
      expect(await group.getAttribute("role")).toBe("group");
      const deploy = await item(page, "deploy");
      expect(deploy).toMatchObject({ label: "Deploy", disabled: "true", cursor: "not-allowed", note: "Only the server operator can deploy", ownLine: true, shown: true });
      const stop = await item(page, "stop");
      expect(stop).toMatchObject({ label: "Stop or resume this server", disabled: "true", cursor: "not-allowed", note: "Only the server operator can stop this server", ownLine: true, shown: true });
      const schedules = await item(page, "schedules");
      expect(schedules).toMatchObject({ label: "Schedules", disabled: null, note: null, shown: true });
      // A tap on a refused item does nothing and leaves the menu open, so its reason stays readable (forced: Playwright counts an
      // aria-disabled control as not clickable, which is the point; a person can still tap it).
      await page.locator('[data-testid="header-menu-deploy"]').click({ force: true });
      expect(await group.isVisible(), "the menu stays open after a tap on a refused item").toBe(true);
      expect(await page.locator("#deploy-title").count(), "no Deploy panel opens").toBe(0);
      // Schedules opens the same panel as the header's button, and the choice closes the menu.
      await page.locator('[data-testid="header-menu-schedules"]').click();
      await page.waitForSelector("#schedules-title");
      expect(await page.locator('[data-testid="header-menu"]').getAttribute("aria-expanded")).toBe("false");
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 90_000);

  it("at 390 x 844, Back closes the viewer's caller popover and keeps the page where it was, and Close takes its history entry away", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await signIn(page, VIEWER_KEY);
      const before = await page.evaluate(() => ({ hash: window.location.hash }));
      expect(await popoverEntry(page)).toBe(false);
      // Back: the popover goes, and the page under it stays (the same hash: Back was spent on the popover, not on the page).
      await openPopover(page, true);
      await page.goBack();
      await page.waitForSelector('[data-testid="caller-popover"]', { state: "detached" });
      expect(await page.evaluate(() => window.location.hash), "Back left the page where it was").toBe(before.hash);
      expect(await popoverEntry(page)).toBe(false);
      expect(await page.locator('[data-testid="caller-chip"]').isVisible()).toBe(true);
      // Close: the popover goes and so does the entry it pushed, so the current entry is the page's own again.
      await openPopover(page, true);
      await page.locator('[data-testid="caller-popover-footer"]').getByRole("button", { name: "Close", exact: true }).click();
      await page.waitForSelector('[data-testid="caller-popover"]', { state: "detached" });
      await page.waitForFunction(() => {
        const state: unknown = window.history.state;
        return !(typeof state === "object" && state !== null && Object.hasOwn(state, "omegaPanel"));
      });
      expect(await page.evaluate(() => window.location.hash), "Close left the page where it was").toBe(before.hash);
      // A tick later nothing has stepped the page again (the popover's Back listener is gone with it).
      await page.waitForTimeout(300);
      expect(await popoverEntry(page)).toBe(false);
      expect(await page.evaluate(() => window.location.hash)).toBe(before.hash);
      expect(await page.locator('[data-testid="caller-popover"]').count()).toBe(0);
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 90_000);

  it("at 1440 x 900, the editor's caller popover holds no Deploy, Schedules or Stop control, and the header shows Deploy", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await signIn(page, EDITOR_KEY);
      expect(await page.locator('[data-testid="header-deploy"]').isVisible(), "the header shows Deploy").toBe(true);
      expect(await page.locator('[data-testid="header"] .header-schedules').isVisible(), "the header shows Schedules").toBe(true);
      await openPopover(page, false);
      const popover = page.locator('[data-testid="caller-popover"]');
      expect(await popover.locator('[data-testid^="caller-open-"]').count(), "no caller-open-* control in the popover").toBe(0);
      // Its controls are the footer's and the lists' disclosure; none is a deployment control (the lists may still name the abilities).
      const controls = await popover.locator('button, a[href], [role="button"], [role="menuitem"]').evaluateAll((elements) => elements.map((element) => (element.textContent ?? "").trim()));
      for (const words of controls) expect(words, `popover control "${words}"`).not.toMatch(/deploy|schedule|stop/i);
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 90_000);
});
