// The header behind omega serve with a signed-in caller (the caller chip shows): on a phone (390 px) it is one row, Deploy, Schedules
// and Stop or resume leave it for the ☰ menu's "Deployment" items (never the caller chip's popover), and on a wide screen Deploy and
// Schedules stay top-level header controls, with Stop or resume beside a Deploy the server refuses. Chromium, the built `omega serve` running the Studio
// fixture project with a policy file that names the caller; deterministic (keyless function models).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const POLICY = `
export const auth = {
  authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-walk-user'] === 'string' ? headers['x-walk-user'] : 'operator' }),
  auth: {}
};
`;

/** The visible controls of the header, each with its top offset, height and name. */
const headerControls = (page: Page) => page.evaluate(() => {
  const header = document.querySelector<HTMLElement>('[data-testid="header"]')!;
  const controls = [...header.querySelectorAll<HTMLElement>('button, a[href], select, input, [role="button"]')].filter((item) => {
    if (item.closest("[hidden], [inert]") !== null) return false;
    const box = item.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(item).display !== "none" && getComputedStyle(item).visibility !== "hidden";
  });
  return {
    height: header.getBoundingClientRect().height,
    controls: controls.map((item) => { const box = item.getBoundingClientRect(); return { name: item.getAttribute("data-testid") ?? item.className ?? item.tagName, top: box.top, height: box.height, left: box.left, right: box.right }; })
  };
});

interface Serve { readonly child: ChildProcess; readonly dir: string; readonly project: string; readonly url: string; readonly token: string }
/** The built omega serve on the fixture project: with the policy file that names the caller, or with none (its one caller is then the server token). */
async function startServe(name: string, policy: boolean): Promise<Serve> {
  const ws = await workspace(name);
  if (policy) {
    const manifestFile = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
    writeFileSync(path.join(ws.project, "auth.mjs"), POLICY);
  }
  const tokenFile = path.join(ws.dir, "serve-token");
  const child = spawn(process.execPath, [CLI, "serve", "--project", ws.project, "--port", "0", "--token-file", tokenFile, "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
    cwd: ws.project, env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") }), stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  child.stderr!.on("data", (chunk) => { out += String(chunk); });
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout!.on("data", (chunk) => { out += String(chunk); const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/); if (found !== null && out.includes("Studio ")) resolve(found[1]!); });
    child.on("close", (code) => reject(new Error(`omega serve exited ${code}: ${out}`)));
  });
  return { child, dir: ws.dir, project: ws.project, url, token: readFileSync(tokenFile, "utf8").trim() };
}

let named: Serve;
let plain: Serve;
let browser: Browser;

beforeAll(async () => {
  browser = await launchEngine("chromium", {});
  named = await startServe("header-phone", true);
  plain = await startServe("header-phone-token", false);
}, 240_000);

afterAll(async () => {
  await browser?.close();
  for (const serve of [named, plain]) if (serve !== undefined) { serve.child.kill("SIGTERM"); await rm(serve.dir, { recursive: true, force: true }); }
});

async function open(width: number, height: number, entry?: string, user?: string, serve = named) {
  const watched = await watchedContext(browser, { viewport: { width, height }, ...(user === undefined ? {} : { extraHTTPHeaders: { "x-walk-user": user } }) });
  const page = await watched.context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(`${serve.url}/#t=${serve.token}`);
  await page.waitForSelector(S.entriesHome);
  if (entry !== undefined) await page.locator(S.entryRow(entry)).click();
  await page.waitForSelector('[data-testid="caller-chip"]');
  await page.waitForTimeout(500);
  return { watched, page };
}

describe("the header behind omega serve", () => {
  for (const [where, entry, user] of [["Home", undefined, undefined], ["an agent", "support", undefined], ["Home with a long caller name", undefined, "a-reviewer-with-a-very-long-sign-in-name"], ["an agent with a long caller name", "support", "a-reviewer-with-a-very-long-sign-in-name"]] as const) {
    it(`on a phone (390 px), ${where} is one header row: every visible control shares one top offset and none covers another`, async () => {
      const { watched, page } = await open(390, 844, entry, user);
      try {
        const { height, controls } = await headerControls(page);
        console.log("HEADER390", where, JSON.stringify({ height, controls }));
        expect(controls.length).toBeGreaterThan(2);
        const tops = controls.map((control) => control.top);
        expect(Math.max(...tops) - Math.min(...tops), `control tops ${JSON.stringify(controls)}`).toBeLessThanOrEqual(2);
        const ordered = [...controls].sort((a, b) => a.left - b.left);
        for (let at = 1; at < ordered.length; at += 1) expect(ordered[at]!.left, `${ordered[at]!.name} starts after ${ordered[at - 1]!.name} ends`).toBeGreaterThanOrEqual(ordered[at - 1]!.right - 0.5);
        expect(Math.max(...controls.map((control) => control.right))).toBeLessThanOrEqual(390);
        // One row: the header is as tall as one 44 px row and its padding, not two.
        expect(height, "header height is one row").toBeLessThanOrEqual(Math.max(...controls.map((control) => control.height)) + 12);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      } finally { await watched.context.close(); }
    }, 60_000);
  }

  // The fixture project's name ("studio-fixture") is 14 characters: at 390 px on Home it shows whole beside the chip.
  for (const [where, entry] of [["Home", undefined]] as const) {
    it(`on a phone (390 px), ${where} shows the project's whole name in its crumb, the name in its title, on one header row`, async () => {
      const name = (JSON.parse(readFileSync(path.join(named.project, "omega.studio.json"), "utf8")) as { name: string }).name;
      expect(name.length).toBeGreaterThanOrEqual(14);
      const { watched, page } = await open(390, 844, entry);
      try {
        const crumb = await page.evaluate(() => {
          const element = document.querySelector<HTMLElement>('[data-testid="header"] .crumb-project')!;
          return { scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, width: element.getBoundingClientRect().width, title: element.getAttribute("title") ?? "" };
        });
        console.log("CRUMB390", where, JSON.stringify(crumb));
        expect(crumb.scrollWidth, `the project's crumb is cut: ${JSON.stringify(crumb)}`).toBeLessThanOrEqual(crumb.clientWidth);
        expect(entry === undefined ? crumb.title.split(" · ")[0] : crumb.title).toBe(name);
        const { height, controls } = await headerControls(page);
        const tops = controls.map((control) => control.top);
        expect(Math.max(...tops) - Math.min(...tops), `control tops ${JSON.stringify(controls)}`).toBeLessThanOrEqual(2);
        expect(height, "header height is one row").toBeLessThanOrEqual(Math.max(...controls.map((control) => control.height)) + 12);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      } finally { await watched.context.close(); }
    }, 60_000);
  }

  it("on a phone (390 px), the chip shows a short caller name in full on Home", async () => {
    const { watched, page } = await open(390, 844, undefined, "robin-reader");
    try {
      const cut = await page.locator('[data-testid="caller-chip"] .caller-chip-words').evaluate((words) => words.scrollWidth > words.clientWidth + 0.5);
      expect(cut, "the chip's words are cut").toBe(false);
    } finally { await watched.context.close(); }
  }, 60_000);

  // The chip gives way before the agent's name does, down to its icon, which stays a 44 px target.
  for (const width of [320, 360, 390, 412, 481, 520, 599]) {
    it.each([
      ["the server token", undefined, () => plain], ["a short name", "operator", () => named], ["a longer name", "robin-reader", () => named], ["an e-mail address", "someone.with.a.name@example.com", () => named]
    ] as const)(`at ${width} px, an agent's page shows the agent's whole name beside the chip of %s`, async (_who, user, serve) => {
      const { watched, page } = await open(width, 844, "router", user, serve());
      try {
        await page.waitForSelector('[data-testid="header-conversations"]');
        const crumb = await page.locator(".crumbs .crumb-entry").evaluate((element) => ({ name: element.textContent, need: element.scrollWidth, has: element.clientWidth }));
        expect(crumb.name).toBe("Router");
        expect(crumb.need, `the agent's crumb is cut: ${JSON.stringify(crumb)}`).toBeLessThanOrEqual(crumb.has);
        const chip = (await page.locator('[data-testid="caller-chip"]').boundingBox())!;
        expect(Math.min(chip.width, chip.height), "the chip's target").toBeGreaterThanOrEqual(44);
        expect(chip.x + chip.width).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      } finally { await watched.context.close(); }
    }, 60_000);
  }

  // Once a turn has run, Story, Map and History take more of the row: the chip is its icon before the name of the chat, or of the agent, is
  // cut, and the name takes all that is left. The chat is named by its long first message, which no phone's row holds.
  it.each([["the server token", undefined, () => plain], ["an e-mail address", "someone.with.a.name@example.com", () => named]] as const)("on a phone, once a turn has run, the chip of %s gives its room to the open chat's name, and to the agent's while only a run is open", async (_who, user, serve) => {
    const { watched, page } = await open(390, 844, "router", user, serve());
    try {
      const box = page.locator("textarea").first();
      await box.fill("Where is my parcel A-1001 today?");
      await box.press("Enter");
      await page.waitForSelector(".crumbs .crumb-thread");
      await page.waitForSelector(".view-toggle-history");
      const row = (crumb: string) => page.evaluate((selector) => {
        const name = document.querySelector<HTMLElement>(`.crumbs ${selector}`)!, chip = document.querySelector<HTMLElement>('[data-testid="caller-chip"]')!.getBoundingClientRect();
        return { need: name.scrollWidth, has: name.clientWidth, name: name.getBoundingClientRect().width, chip: chip.width, right: chip.right, page: document.documentElement.scrollWidth, height: document.querySelector('[data-testid="header"]')!.getBoundingClientRect().height };
      }, crumb);
      const run = new URL(page.url().replace("#", "")).searchParams.get("run");
      expect(run, page.url()).not.toBeNull();
      for (const [where, crumb] of [["the chat", ".crumb-thread"], ["its run", ".crumb-entry"]] as const) {
        if (where === "its run") { await page.goto(`${serve().url}/#/e/router?run=${run}`); await page.waitForSelector(".view-toggle-history"); await page.waitForSelector(".crumbs .crumb-thread", { state: "detached" }); }
        for (const width of [320, 360, 390, 412, 480, 481, 520, 560, 599, 600, 700]) {
          await page.setViewportSize({ width, height: 844 });
          await page.waitForTimeout(150);
          const seen = await row(crumb), said = `${where} at ${width} px: ${JSON.stringify(seen)}`;
          console.log("HEADERTURN", said);
          expect(seen.name, `the name has room, ${said}`).toBeGreaterThan(width === 360 ? 0 : 35);
          if ((where === "the chat" && width <= 480) || seen.need > seen.has) expect(seen.chip, `the chip is its icon while the name is cut, ${said}`).toBeLessThanOrEqual(44.5);
          // At 320 px the name has a line of its own; from 412 px the row holds it. No part of the project's name takes its place.
          if (where === "its run" && (width === 320 || width >= 412)) expect(seen.need, said).toBeLessThanOrEqual(seen.has);
          expect(seen.chip, said).toBeGreaterThanOrEqual(44);
          expect(Math.max(seen.right, seen.page), said).toBeLessThanOrEqual(width);
          expect(seen.height, `one row, ${said}`).toBeLessThanOrEqual(width === 320 ? 100 : 56);
          const { controls } = await headerControls(page);
          expect(Math.min(...controls.map((control) => control.left)), said).toBeGreaterThanOrEqual(0);
          expect(Math.max(...controls.map((control) => control.right)), said).toBeLessThanOrEqual(width);
        }
      }
    } finally { await watched.context.close(); }
  }, 90_000);

  it("on a phone (390 px), the Runs sheet's Close keeps its word inside its border", async () => {
    const { watched, page } = await open(390, 844, "tree");
    try {
      // A task tree with no task yet opens its input by itself, over the ⋯ on a phone.
      await page.waitForSelector('[data-testid="input-panel"]');
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="input-panel"]', { state: "detached" });
      await page.locator('[data-testid="run-menu"]').click();
      await page.locator('[data-testid="run-menu-runs"]').click();
      await page.waitForSelector('[data-testid="runs-close"]');
      const close = await page.evaluate(() => {
        const button = document.querySelector<HTMLElement>('[data-testid="runs-close"]')!;
        const box = button.getBoundingClientRect();
        return { overflows: button.scrollWidth > button.clientWidth + 0.5, shrinks: getComputedStyle(button).flexShrink !== "0", right: box.right };
      });
      expect(close.overflows, "Close's word overflows its button").toBe(false);
      // However long the sheet's about line, Close keeps the width of its word.
      expect(close.shrinks, "Close shrinks below its word").toBe(false);
      expect(close.right).toBeLessThanOrEqual(390);
    } finally { await watched.context.close(); }
  }, 60_000);

  // A header holding the conversations button and the Story / Map toggle may need two rows; then it is exactly two, nothing overlaps, and every control is a 44 px target.
  for (const [where, user] of [["a workflow page with conversations and Story / Map", undefined], ["the same with a long caller name", "a-reviewer-with-a-very-long-sign-in-name"]] as const) {
    it(`on a phone (390 px), ${where}: at most two rows, no overlap, 44 px targets, no sideways scroll`, async () => {
      const { watched, page } = await open(390, 844, "router", user);
      try {
        await page.waitForSelector('[data-testid="header-conversations"]');
        await page.waitForSelector(".view-toggle, .view-toggle-one");
        await page.waitForTimeout(300);
        const { height, controls } = await headerControls(page);
        console.log("HEADER390TOGGLES", where, JSON.stringify({ height, controls }));
        const names = controls.map((control) => control.name);
        expect(names, "the toggle-holding header").toContain("header-conversations");
        const rows = [...new Set(controls.map((control) => Math.round(control.top / 10)))];
        expect(rows.length, `rows of ${JSON.stringify(controls)}`).toBeLessThanOrEqual(2);
        // Two rows: the header is two 44 px rows and their padding, not three.
        expect(height, "header height").toBeLessThanOrEqual(rows.length * 44 + 16);
        for (const control of controls) { expect(control.height, `${control.name} height`).toBeGreaterThanOrEqual(44); expect(control.right, `${control.name} right`).toBeLessThanOrEqual(390); expect(control.left).toBeGreaterThanOrEqual(0); }
        for (const a of controls) for (const b of controls) {
          if (a === b) continue;
          const apart = a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.top + a.height <= b.top + 0.5 || b.top + b.height <= a.top + 0.5;
          expect(apart, `${a.name} and ${b.name} overlap: ${JSON.stringify([a, b])}`).toBe(true);
        }
        const chip = controls.find((control) => control.name === "caller-chip")!;
        expect(chip.right - chip.left, "the chip keeps its icon readable").toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        const header = await page.evaluate(() => { const r = document.querySelector<HTMLElement>('[data-testid="header"]')!.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
        const chipBox = await page.locator('[data-testid="caller-chip"]').boundingBox();
        expect(chipBox!.y + chipBox!.height, "the chip is inside the header").toBeLessThanOrEqual(header.bottom + 0.5);
      } finally { await watched.context.close(); }
    }, 60_000);
  }

  it("on a phone, Deploy, Schedules and Stop or resume are the ☰ menu's Deployment items, not the caller chip's: Deploy off, with its reason on its own line, for a project user the server refuses it", async () => {
    const { watched, page } = await open(390, 844);
    try {
      await page.locator('[data-testid="header-menu"]').click();
      const group = page.locator('[data-testid="header-menu-deployment"]');
      await group.waitFor();
      expect(await group.isVisible(), "the ☰ menu's Deployment group shows on a phone").toBe(true);
      // The heading's words as written (the stylesheet draws them in capitals, which innerText would report).
      expect((await group.locator(".header-places-head").textContent())?.trim()).toBe("Deployment");
      // The same per-caller list the popover's "You can't" rows read (info.caller.may), asked of the real server: it refuses this user
      // Deploy (operator-only), so the item is off in the one refused style, its reason in words under its label.
      const deploy = page.locator('[data-testid="header-menu-deploy"]');
      expect(await deploy.getAttribute("aria-disabled")).toBe("true");
      // The reason is its own line beside the item, linked to it, so the item's name stays its label alone.
      const noteId = await deploy.getAttribute("aria-describedby");
      expect(noteId).not.toBeNull();
      expect(await page.locator(`[id="${noteId!}"]`).textContent()).toBe("Only the server operator can deploy");
      expect((await deploy.textContent())?.trim()).toBe("Deploy");
      const lines = await deploy.evaluate((element) => {
        const note = document.getElementById(element.getAttribute("aria-describedby")!)!;
        const label = document.createRange();
        label.setStart(element.firstChild!, 0); label.setEnd(element.firstChild!, (element.firstChild!.textContent ?? "").length);
        return { label: element.firstChild?.textContent ?? "", labelBottom: label.getBoundingClientRect().bottom, noteTop: note.getBoundingClientRect().top };
      });
      expect(lines.label).toBe("Deploy");
      expect(lines.noteTop, "the reason starts on a line under the label").toBeGreaterThanOrEqual(lines.labelBottom - 1);
      // The header's own Deploy and Schedules have left the row: the menu's items stand in for them.
      expect(await page.locator('[data-testid="header-deploy"]').isVisible()).toBe(false);
      expect(await page.locator(".header-schedules").isVisible()).toBe(false);
      // Schedules opens the same panel as the header's button.
      await page.locator('[data-testid="header-menu-schedules"]').click();
      await page.waitForSelector("#schedules-title");
      await page.keyboard.press("Escape");
      await page.waitForSelector("#schedules-title", { state: "detached" });
      // The caller chip's popover no longer holds any deployment control.
      await page.locator('[data-testid="caller-chip"]').click();
      await page.waitForSelector('[data-testid="caller-popover"]');
      expect(await page.locator('[data-testid="caller-popover"] [data-testid^="caller-open-"]').count(), "no caller-open-* in the popover").toBe(0);
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 60_000);

  it("at 1440 px Home keeps Deploy and Schedules as top-level header controls, with Stop or resume beside a refused Deploy and each reason inside the header", async () => {
    const { watched, page } = await open(1440, 900);
    try {
      const { controls } = await headerControls(page);
      console.log("HEADER1440", JSON.stringify(controls.map((control) => control.name)));
      const names = controls.map((control) => control.name);
      // Before the deployment controls left the caller's popover this was 8 (brand, Deploy, Schedules, Projects, Runs, Review, the
      // caller chip, the theme). The server refuses this user Deploy, so DeployAction now also draws Stop or resume in the header
      // (off too: stopping is operator-only), the one way to it for a caller who can't open Deploy. Monitor and Help came later: 11, named one by one.
      expect([...names].sort()).toEqual(["brand", "header-nav header-schedules", "caller-chip", "header-deploy", "header-stop", "monitor-open", "projects-link", "review-open", "runs-open", "header-help", "theme-toggle"].sort());
      expect(await page.locator('[data-testid="header-deploy"]').isDisabled()).toBe(true);
      expect(await page.locator('[data-testid="header-stop"]').isDisabled()).toBe(true);
      // Each refused control's reason is the line under it, inside the header's height (not spilling over the page under it).
      const reasons = await page.evaluate(() => {
        const header = document.querySelector<HTMLElement>('[data-testid="header"]')!.getBoundingClientRect();
        return { bottom: header.bottom, notes: [...document.querySelectorAll<HTMLElement>('[data-testid="header"] .header-act > .refused-note')].map((note) => ({ words: note.textContent, bottom: note.getBoundingClientRect().bottom })) };
      });
      expect(reasons.notes.map((note) => note.words)).toEqual(["Only the server operator can deploy", "Only the server operator can stop this server"]);
      for (const note of reasons.notes) expect(note.bottom, `${note.words ?? ""} ends inside the header`).toBeLessThanOrEqual(reasons.bottom + 0.5);
      expect(await page.locator('[data-testid="caller-more"]').count()).toBe(0);
      // The ☰ menu's Deployment group is not drawn on a wide screen: the header's own buttons are the way.
      expect(await page.locator('[data-testid="header-menu"]').isVisible()).toBe(false);
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 60_000);

  it("on a tablet's touch screen, every button of the caller's popover and of its key form is 44 px high and inside it", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });
    try {
      const page = await watched.context.newPage();
      await page.goto(`${plain.url}/#t=${plain.token}`);
      await page.waitForSelector(S.entriesHome);
      await page.getByTestId("caller-chip").click();
      const popover = page.getByTestId("caller-popover");
      await popover.waitFor();
      const outside = () => popover.evaluate((box) => {
        const around = box.getBoundingClientRect();
        const buttons = [...box.querySelectorAll("button")].map((button) => ({ word: button.textContent, at: button.getBoundingClientRect() }));
        return { count: buttons.length, wrong: buttons.filter(({ at }) => at.height < 44 || at.width < 44 || at.left < around.left || at.right > around.right || at.bottom > around.bottom).map(({ word, at }) => `${word} ${at.width} x ${at.height}`) };
      });
      expect(await outside()).toEqual({ count: 3, wrong: [] });
      await page.getByTestId("caller-switch-key").click();
      await page.getByTestId("caller-key-show").waitFor();
      expect(await outside()).toEqual({ count: 3, wrong: [] });
      expect((await page.getByTestId("caller-key-field").boundingBox())!.height).toBeGreaterThanOrEqual(44);
    } finally { await watched.context.close(); }
  }, 60_000);

  /** The agent's page, and the page of one run of it, on a server that says it is a deployment of this name. */
  async function deployed(name: string, width: number) {
    const { watched, page } = await open(width, 844, undefined, "robin-reader");
    await page.route("**/studio/v1/info", async (route) => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, json: { ...await answer.json() as object, deployment: { name, revision: 7 } } });
    });
    const send = async (route: string, body: unknown) => {
      const answer = await fetch(`${named.url}/studio/v1/${route}`, { method: "POST", headers: { authorization: `Bearer ${named.token}`, "content-type": "application/json", "x-walk-user": "robin-reader" }, body: JSON.stringify(body) });
      return await answer.json() as { readonly id: string };
    };
    const thread = await send("threads", { entryId: "router" });
    const run = await send(`threads/${thread.id}/runs`, { input: { question: "Which route is this?" } });
    const show = async (at: string) => {
      await page.goto("about:blank");
      await page.goto(`${named.url}/${at}`);
      await page.waitForSelector(".header-deployment", { state: "attached" });
      await page.waitForSelector(at.includes("run=") ? ".view-toggle-history" : ".view-toggle");
      await page.waitForTimeout(200);
    };
    return { watched, page, show, places: ["#/e/router", `#/e/router?run=${run.id}`, `#/t/${thread.id}?run=${run.id}`] as const };
  }
  const LONG_DEPLOYMENT = "customer-support-assistant-europe-west1";

  it.each(["support-bot", LONG_DEPLOYMENT])("at 320 px, the deployment's name %s takes no line of its own, and the caller's panel opens under the chip", async (name) => {
    const { watched, page, show, places } = await deployed(name, 320);
    try {
      for (const at of places) {
        await show(at);
        const { height, controls } = await headerControls(page), said = `${at}: ${height} px, ${JSON.stringify(controls)}`;
        expect(height, said).toBeLessThanOrEqual(at.includes("run=") ? 100 : 80);
        expect(Math.min(...controls.map((control) => control.left)), said).toBeGreaterThanOrEqual(0);
        expect(Math.max(...controls.map((control) => control.right)), said).toBeLessThanOrEqual(320);
        await page.getByTestId("caller-chip").click();
        const panel = (await page.getByTestId("caller-popover").boundingBox())!, chip = (await page.getByTestId("caller-chip").boundingBox())!;
        expect(panel.y, `the panel starts under the chip, ${said}`).toBeGreaterThanOrEqual(chip.y + chip.height);
      }
    } finally { await watched.context.close(); }
  }, 90_000);

  it.each(["support-bot", LONG_DEPLOYMENT])("on a narrow desktop window, the deployment's name %s leaves the agent's name whole and the project's in view", async (name) => {
    const { watched, page, show, places } = await deployed(name, 1024);
    try {
      for (const at of places) {
        // Story, Map and History, which `show` waits for, stand in the header below 1280 px.
        await page.setViewportSize({ width: 1024, height: 844 });
        await show(at);
        for (const width of [900, 1024, 1100, 1280]) {
          await page.setViewportSize({ width, height: 844 });
          await page.waitForTimeout(150);
          const names = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>(".crumbs > :is(.crumb-project, .crumb-entry, .crumb-thread)")].map((crumb) => [crumb.className.replace("crumb-", ""), { need: crumb.scrollWidth, has: crumb.clientWidth }])));
          const { height, controls } = await headerControls(page), said = `${at} at ${width} px: ${JSON.stringify({ names, height, controls })}`;
          console.log("HEADERWIDE", name, `${at.slice(0, 4)}${at.includes("run=") ? " run" : ""} ${width}`, JSON.stringify(names));
          if (at.startsWith("#/e/")) expect(names["entry"]!.need, `the agent's name is whole, ${said}`).toBeLessThanOrEqual(names["entry"]!.has);
          for (const crumb of Object.values(names)) expect(crumb.has, `no name is gone, ${said}`).toBeGreaterThanOrEqual(20);
          expect(height, `one row, ${said}`).toBeLessThanOrEqual(56);
          expect(Math.max(...controls.map((control) => control.right)), said).toBeLessThanOrEqual(width);
          const ordered = [...controls].sort((a, b) => a.left - b.left);
          for (let next = 1; next < ordered.length; next += 1) expect(ordered[next]!.left, said).toBeGreaterThanOrEqual(ordered[next - 1]!.right - 0.5);
        }
      }
    } finally { await watched.context.close(); }
  }, 90_000);

  // Last: from here on every page of this server says that something waits.
  it("on a phone, a run that waits for a decision leaves every control of its page's header inside the window", async () => {
    const send = async (route: string, body: unknown) => {
      const answer = await fetch(`${named.url}/studio/v1/${route}`, { method: "POST", headers: { authorization: `Bearer ${named.token}`, "content-type": "application/json", "x-walk-user": "operator" }, body: JSON.stringify(body) });
      return await answer.json() as { readonly id: string; readonly status?: string };
    };
    const thread = await send("threads", { entryId: "review-gate" });
    const run = await send(`threads/${thread.id}/runs`, { input: { draft: "Ship it" } });
    expect(run.status).toBe("waiting");
    const { watched, page } = await open(390, 844, undefined, "operator");
    try {
      for (const at of [`#/t/${thread.id}?run=${run.id}`, `#/e/review-gate?run=${run.id}`]) {
        await page.goto(`${named.url}/${at}`);
        await page.waitForSelector(".view-toggle-history");
        await page.waitForSelector('[data-testid="header"] .waiting-badge');
        for (const width of [320, 360, 390, 400, 401, 412, 480, 481, 520, 599]) {
          await page.setViewportSize({ width, height: 844 });
          await page.waitForTimeout(150);
          const { controls } = await headerControls(page), said = `${at} at ${width} px: ${JSON.stringify(controls)}`;
          expect(controls.map((control) => control.name), said).toEqual(expect.arrayContaining(["header-menu", "header-conversations", "caller-chip"]));
          expect(Math.min(...controls.map((control) => control.left)), said).toBeGreaterThanOrEqual(0);
          expect(Math.max(...controls.map((control) => control.right)), said).toBeLessThanOrEqual(width);
          for (const control of controls) expect(Math.min(control.right - control.left, control.height), `${control.name}, ${said}`).toBeGreaterThanOrEqual(44);
          expect(await page.evaluate(() => document.documentElement.scrollWidth), said).toBeLessThanOrEqual(width);
        }
      }
    } finally { await watched.context.close(); }
  }, 60_000);
});
