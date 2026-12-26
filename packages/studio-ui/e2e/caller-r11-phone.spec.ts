// The key-switch toast and the conversations rail on a phone and a wide window. After a key switch the page says once "Now signed in
// as Vera Viewer" in a toast: at 390 x 844 (touch) and 1440 x 900 the header's logo, caller chip and ☰ (on a phone) sit exactly where
// they sat before it showed, the header keeps its height, the toast covers none of them and stays inside the window, and Escape
// takes it away. At 390 x 844 the open conversations rail leaves no page words readable past its edge: whatever lies right of it is
// the rail itself or its scrim. On the Runs page, at both sizes, the first press outside an open row menu only closes it (the run under
// the press opens on the next press), Tab out of it closes it, a tap on a refused item leaves it open with its reason in view, and
// on a phone the menu does not cover its own run's title. On the map, at both sizes, a selected agent card's refused Code chip and
// its reason sit clear of the card's border and of the edges leaving it. Chromium, the built `omega serve` running the Studio fixture project with a policy file that names the
// viewer; deterministic (keyless function models, nothing is run).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const VIEWER_KEY = "sk-vera-0011";
const EDITOR_KEY = "sk-ada-0011";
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
      if (request.principal?.id === "u_vera") return { allow: false, status: 403, reason: "Viewers can look but not change anything." };
      return { allow: true };
    }
  }
};
`;

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;
let threadId = "";

beforeAll(async () => {
  ws = await workspace("caller-r11-phone");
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
  // The editor starts a conversation, so the viewer's rail lists one.
  const made = await fetch(`${url}/studio/v1/threads`, {
    method: "POST", headers: { authorization: `Bearer ${EDITOR_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ entryId: "support", name: "Refund for order A-1001" })
  });
  expect(made.status, await made.clone().text()).toBeLessThan(300);
  threadId = ((await made.json()) as { id: string }).id;
  // Two runs in it, so the Runs page lists rows with their ⋯ menus.
  for (const message of ["Where is my refund for order A-1001?", "Can I change my plan?"]) {
    const ran = await fetch(`${url}/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, {
      method: "POST", headers: { authorization: `Bearer ${EDITOR_KEY}`, "content-type": "application/json" }, body: JSON.stringify({ input: { message } })
    });
    expect(ran.status, await ran.clone().text()).toBeLessThan(300);
  }
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

type Box = { x: number; y: number; width: number; height: number };
/** The header's own boxes: the logo, the caller chip, the ☰ (when shown) and the header itself. */
const headerBoxes = (page: Page) => page.evaluate(() => {
  const box = (selector: string): Box | null => {
    const element = document.querySelector<HTMLElement>(selector);
    if (element === null) return null;
    const rect = element.getBoundingClientRect();
    return rect.width === 0 && rect.height === 0 ? null : { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  return { header: box('[data-testid="header"]'), brand: box('[data-testid="brand"]'), chip: box('[data-testid="caller-chip"]'), menu: box('[data-testid="header-menu"]') };
});
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const SIZES = [
  { name: "390 x 844", viewport: { width: 390, height: 844 }, touch: true },
  { name: "1440 x 900", viewport: { width: 1440, height: 900 }, touch: false }
] as const;

describe("the key-switch toast", () => {
  for (const size of SIZES) {
    it(`at ${size.name}, says who is signed in without moving or covering the header, and Escape takes it away`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await page.goto(`${url}/#t=${VIEWER_KEY}`);
        await page.waitForSelector('[data-testid="caller-chip"]');
        await page.waitForSelector('[data-testid="header"] .header-schedules', { state: "attached" });
        const before = await headerBoxes(page);
        // The flag the caller popover's Use this key leaves before its reload.
        await page.evaluate(() => sessionStorage.setItem("omega.studio.keySwitched", "1"));
        await page.reload();
        await page.waitForSelector('[data-testid="caller-chip"]');
        await page.waitForFunction(() => document.querySelector('.caller-said[role="status"]')?.textContent === "Now signed in as Vera Viewer");
        await page.waitForSelector('[data-testid="header"] .header-schedules', { state: "attached" });
        const after = await headerBoxes(page);
        const toast = await page.locator('[data-testid="caller-switched-toast"]').boundingBox();
        expect(toast, "the toast is drawn").not.toBeNull();
        for (const key of ["header", "brand", "chip", "menu"] as const) {
          const was = before[key], now = after[key];
          expect(now === null, `${key} shown as before`).toBe(was === null);
          if (was === null || now === null) continue;
          for (const side of ["x", "y", "width", "height"] as const) expect(Math.abs(now[side] - was[side]), `${key} ${side} unmoved`).toBeLessThan(0.5);
          if (key !== "header") expect(overlaps(toast!, now), `the toast covers no ${key}`).toBe(false);
        }
        if (size.touch) expect(after.menu, "the ☰ is shown on a phone").not.toBeNull();
        if (after.menu !== null) expect(after.menu.x + after.menu.width, "the ☰ inside the window").toBeLessThanOrEqual(size.viewport.width);
        expect(toast!.x).toBeGreaterThanOrEqual(0);
        expect(toast!.x + toast!.width).toBeLessThanOrEqual(size.viewport.width);
        expect(toast!.y + toast!.height).toBeLessThanOrEqual(size.viewport.height);
        // Readable: the words at 12 px or more, on the page's own surface.
        const look = await page.locator('[data-testid="caller-switched-toast"]').evaluate((element) => {
          const style = getComputedStyle(element);
          return { size: parseFloat(style.fontSize), background: style.backgroundColor };
        });
        expect(look.size).toBeGreaterThanOrEqual(12);
        expect(look.background).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => document.querySelector('.caller-said[role="status"]')?.textContent === "");
        expect(await page.locator('[data-testid="caller-switched-toast"] button').count(), "its close button goes with it").toBe(0);
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);
  }
});

describe("the conversations rail on a phone", () => {
  it("at 390 x 844, leaves no page words readable past its edge", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await page.goto(`${url}/#t=${VIEWER_KEY}`);
      await page.waitForSelector('[data-testid="caller-chip"]');
      await page.goto(`${url}/#/t/${encodeURIComponent(threadId)}`);
      await page.waitForSelector('[data-testid="threads-rail"]', { state: "attached" });
      if (await page.locator('[data-testid="threads-rail"][data-open="true"]').count() === 0) {
        const header = page.locator('[data-testid="header-conversations"]');
        if (await header.count() > 0 && await header.first().isVisible()) await header.first().click();
        else await page.locator('[data-testid="rail-toggle"]').first().click();
      }
      await page.waitForSelector('[data-testid="threads-rail"][data-open="true"]');
      const past = await page.evaluate(() => {
        const rail = document.querySelector<HTMLElement>('[data-testid="threads-rail"][data-open="true"]')!.getBoundingClientRect();
        const misses: string[] = [];
        // Points right of the rail's edge, down its height: each is the rail, its scrim, or (a rail as wide as the window) nothing.
        for (let y = rail.top + 20; y < rail.bottom - 4; y += 40) {
          for (const x of [rail.right + 4, rail.right + 40, window.innerWidth - 6]) {
            if (x >= window.innerWidth) continue;
            const hit = document.elementFromPoint(x, y);
            if (hit === null) continue;
            if (hit.closest('[data-testid="threads-rail"], [data-testid="rail-scrim"]') !== null) continue;
            misses.push(`${Math.round(x)},${Math.round(y)} ${hit.tagName}.${hit.className}`);
          }
        }
        return { right: rail.right, misses };
      });
      expect(past.misses, JSON.stringify(past)).toEqual([]);
      // A scrim, when drawn, is nearly opaque.
      const scrim = await page.locator('[data-testid="rail-scrim"]').evaluate((element) => {
        const style = getComputedStyle(element);
        return { display: style.display, background: style.backgroundColor };
      });
      if (scrim.display !== "none") {
        const alpha = Number(/rgba?\([^)]*[,/]\s*([\d.]+)\)/.exec(scrim.background)?.[1] ?? "1");
        expect(alpha, scrim.background).toBeGreaterThanOrEqual(0.8);
        // A tap on it closes the rail.
        await page.mouse.click(Math.min(past.right + 40, 380), 420);
        await page.waitForSelector('[data-testid="threads-rail"][data-open="true"]', { state: "detached" });
      }
      expect(watched.errors).toEqual([]);
    } finally { await watched.context.close(); }
  }, 90_000);
});

describe("a run row's ⋯ menu", () => {
  for (const size of SIZES) {
    it(`at ${size.name}, the first press outside only closes it, Tab out closes it, and a refused item keeps it open with its reason`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await page.goto(`${url}/#t=${VIEWER_KEY}`);
        await page.waitForSelector('[data-testid="caller-chip"]');
        await page.goto(`${url}/#/runs`);
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="runs-row"]').length >= 2);
        const rows = page.locator('[data-testid="runs-row"]');
        const dots = page.locator('[data-testid="run-actions"]');
        const menu = page.locator('[role="menu"][aria-label="Run actions"]');
        const hash = () => page.evaluate(() => location.hash);
        const start = await hash();
        await dots.nth(1).click();
        await menu.waitFor();
        // On a phone the menu leaves its own run's title in view.
        if (size.touch) {
          const title = await rows.nth(1).locator(".preset-row-name").boundingBox();
          const box = await menu.boundingBox();
          expect(overlaps(title!, box!), "the menu covers no part of its run's title").toBe(false);
        }
        // A refused item: the tap does nothing and the menu stays, its reason in view.
        const refused = menu.locator('[role="menuitem"][aria-disabled="true"]').first();
        expect(await refused.count(), "the viewer's menu holds a refused item").toBeGreaterThan(0);
        {
          if (size.touch) await refused.tap({ force: true }); else await refused.click({ force: true });
          expect(await menu.isVisible(), "the menu stays open").toBe(true);
          expect(await refused.locator(".refused-note").isVisible(), "its reason is in view").toBe(true);
          expect(await hash()).toBe(start);
        }
        // The first press on another run only closes the menu.
        const first = await rows.nth(0).boundingBox();
        const at = { x: first!.x + 12, y: first!.y + first!.height / 2 };
        if (size.touch) await page.touchscreen.tap(at.x, at.y); else await page.mouse.click(at.x, at.y);
        await menu.waitFor({ state: "detached" });
        await page.waitForTimeout(300);
        expect(await hash(), "the press that closed the menu opened no run").toBe(start);
        // Tab out of the open menu (the first row's, so the next row's controls follow it) closes it.
        await dots.nth(0).focus();
        await page.keyboard.press("Enter");
        await menu.waitFor();
        for (let i = 0; i < 6 && await menu.count() > 0; i += 1) await page.keyboard.press("Tab");
        expect(await menu.count(), "Tab out of the menu closes it").toBe(0);
        // The next press opens the run.
        if (size.touch) await page.touchscreen.tap(at.x, at.y); else await page.mouse.click(at.x, at.y);
        await page.waitForFunction((was) => location.hash !== was, start);
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);
  }
});

describe("a map card's refused Code", () => {
  for (const size of SIZES) {
    it(`at ${size.name}, the chip and its reason sit clear of the card's border and of its edges`, async () => {
      // An entry whose map has a coded card with an edge leaving it (Code shows on a selected agent, tool, decision… card).
      const get = async (where: string) => (await fetch(`${url}${where}`, { headers: { authorization: `Bearer ${EDITOR_KEY}` } })).json() as Promise<unknown>;
      const listed = await get("/studio/v1/entries") as { entries: { id: string }[] };
      let entry = "";
      let node: { id: string } | undefined;
      for (const one of listed.entries) {
        const graph = await get(`/studio/v1/entries/${encodeURIComponent(one.id)}/graph`) as { nodes?: { id: string; kind: string; depth: number }[]; edges?: { source: string; target: string }[] };
        node = (graph.nodes ?? []).find((card) => card.depth === 0 && card.kind === "agent" && (graph.edges ?? []).some((edge) => edge.source === card.id));
        if (node !== undefined) { entry = one.id; break; }
      }
      expect(node, "a fixture entry with an agent card that has an edge leaving it").toBeDefined();
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      const card = page.locator(`[data-testid="studio-node"][data-node-id="${node!.id}"]`);
      const code = card.locator('[data-testid="node-code"]');
      const selected = () => card.evaluate((element) => element.closest(".react-flow__node")!.classList.contains("selected"));
      const select = async () => {
        await page.goto(`${url}/#t=${VIEWER_KEY}`);
        await page.waitForSelector('[data-testid="caller-chip"]');
        await page.goto(`${url}/#/e/${encodeURIComponent(entry)}?node=${encodeURIComponent(node!.id)}`);
        if (size.touch) await page.locator('[data-testid="map-open"]').first().click();
        await card.waitFor();
      };
      try {
        // omega serve keeps the code of a project to itself, so its page has no Code at all.
        await select();
        if (!(await selected())) await card.click();
        await expect.poll(selected, { message: "the card is selected" }).toBe(true);
        await page.waitForTimeout(400);
        expect(await code.count(), "omega serve offers no Code").toBe(0);
        // The same page before a host that does edit code, for a caller who may not open it.
        await page.route("**/studio/v1/info", async (route) => {
          const answer = await route.fetch();
          const info = await answer.json() as { capabilities: string[] };
          await route.fulfill({ response: answer, json: { ...info, capabilities: [...info.capabilities, "source-edit"] } });
        });
        await page.goto("about:blank");
        await select();
        if (await code.count() === 0) await card.click();
        await code.waitFor();
        await page.waitForTimeout(400);
        const found = await card.evaluate((element) => {
          const rect = (one: Element) => { const box = one.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height }; };
          const chip = element.querySelector<HTMLButtonElement>('[data-testid="node-code"]')!;
          // The chip as drawn: its ::before, inset inside the button (graph units, scaled to the screen).
          const button = rect(chip);
          const scale = button.height / chip.offsetHeight;
          const before = getComputedStyle(chip, "::before");
          const top = parseFloat(before.top) * scale, left = parseFloat(before.left) * scale;
          const drawn = { x: button.x + left, y: button.y + top, width: button.width - 2 * left, height: button.height - 2 * top };
          const reason = element.querySelector(".node-code-refused");
          // Points along every edge on the map, on the screen.
          const points = [...document.querySelectorAll<SVGPathElement>(".react-flow__edge path.react-flow__edge-path, .react-flow__edge path")].flatMap((path) => {
            const matrix = path.getScreenCTM();
            if (matrix === null) return [];
            const length = path.getTotalLength();
            return Array.from({ length: 81 }, (_, i) => {
              const at = path.getPointAtLength((length * i) / 80);
              return { x: matrix.a * at.x + matrix.c * at.y + matrix.e, y: matrix.b * at.x + matrix.d * at.y + matrix.f };
            });
          });
          return { card: rect(element), drawn, reason: reason === null ? null : rect(reason), points, disabled: chip.disabled };
        });
        expect(found.disabled, "the viewer's Code is off").toBe(true);
        expect(found.reason, "its reason is shown").not.toBeNull();
        const below = found.card.y + found.card.height;
        expect(found.drawn.y, "the chip is drawn under the card's border").toBeGreaterThanOrEqual(below);
        // The reason is inside the card's border.
        expect(found.reason!.y).toBeGreaterThanOrEqual(found.card.y);
        expect(found.reason!.y + found.reason!.height).toBeLessThanOrEqual(below);
        expect(found.reason!.x).toBeGreaterThanOrEqual(found.card.x);
        expect(found.reason!.x + found.reason!.width).toBeLessThanOrEqual(found.card.x + found.card.width);
        expect(found.points.length, "edges on the map").toBeGreaterThan(0);
        const inside = (point: { x: number; y: number }, box: Box) => point.x > box.x && point.x < box.x + box.width && point.y > box.y && point.y < box.y + box.height;
        const crossing = found.points.filter((point) => inside(point, found.drawn) || inside(point, found.reason!));
        expect(crossing, `edges crossing the chip or its reason: ${JSON.stringify({ crossing, card: found.card, drawn: found.drawn, reason: found.reason })}`).toEqual([]);
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);
  }
});
