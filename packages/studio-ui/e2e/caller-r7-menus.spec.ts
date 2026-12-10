// The conversations rail's menus and the one refused-control look, for a viewer (every write refused with a 403 reason), at
// 1440 x 900 and at 390 x 844 (touch). The rail's ⋯ menu shows "Delete conversations older than…" greyed with "Your role can't
// delete conversations" on a line of its own under it; Esc closes it and puts focus back on its ⋯, and a click away closes it. A
// conversation's ⋯ menu gives focus back to its ⋯ on Esc. A conversation's metadata Edit, the composer's Run several and the Projects
// page's New project, each refused, are drawn in the one refused look: a not-allowed cursor, never the link colour or a filled
// primary button. Chromium, the built `omega serve` running the Studio fixture project with a policy file that names an editor
// (Ada Lovelace, who seeds a conversation) and the viewer; deterministic (keyless function models, nothing is run).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const VIEWER_KEY = "sk-vera-0002";
const EDITOR_KEY = "sk-ada-0002";
const DELETE_REFUSED = "Your role can't delete conversations";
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
let threadId = "";

beforeAll(async () => {
  ws = await workspace("caller-r7-menus");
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
    serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}`)));
  });
  // The editor starts a conversation, so the viewer's rail lists one (its ⋯ menu shows only with something to delete).
  const made = await fetch(`${url}/studio/v1/threads`, {
    method: "POST", headers: { authorization: `Bearer ${EDITOR_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ entryId: "support", name: "Refund for order A-1001" })
  });
  expect(made.status, await made.clone().text()).toBeLessThan(300);
  threadId = ((await made.json()) as { id: string }).id;
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const SIZES = [
  { name: "1440 x 900", viewport: { width: 1440, height: 900 }, touch: false },
  { name: "390 x 844", viewport: { width: 390, height: 844 }, touch: true }
] as const;

async function signIn(page: Page): Promise<void> {
  await page.goto(`${url}/#t=${VIEWER_KEY}`);
  await page.waitForSelector('[data-testid="caller-chip"]');
}
/** The conversation's page with the rail shown (a phone opens it from its toggle). */
async function openRail(page: Page): Promise<void> {
  await page.goto(`${url}/#/t/${encodeURIComponent(threadId)}`);
  await page.waitForSelector('[data-testid="threads-rail"]', { state: "attached" });
  if (await page.locator('[data-testid="threads-rail"][data-open="true"]').count() === 0) {
    // A phone opens the list from the header's Conversations; a wide window from the rail's own toggle.
    const header = page.locator('[data-testid="header-conversations"]');
    if (await header.count() > 0 && await header.first().isVisible()) await header.first().click();
    else await page.locator('[data-testid="rail-toggle"]').first().click();
  }
  await page.waitForSelector('[data-testid="rail-menu"]');
  await page.waitForSelector('[data-testid="thread-menu"]');
}
const focusedTestId = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName ?? null);

/** A control's look against the page's link and primary colours, resolved to rgb by the browser. */
async function look(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((control) => {
    const resolve = (property: "color" | "backgroundColor", value: string) => {
      const probe = document.createElement("span");
      probe.style[property] = value; document.body.append(probe);
      const got = getComputedStyle(probe)[property]; probe.remove(); return got;
    };
    const style = getComputedStyle(control);
    return {
      cursor: style.cursor, color: style.color, background: style.backgroundColor, underline: style.textDecorationLine.includes("underline"),
      link: resolve("color", "var(--primary-ink)"), primary: resolve("color", "var(--primary)"), fill: resolve("backgroundColor", "var(--primary-fill)")
    };
  });
}
function expectRefusedLook(name: string, seen: Awaited<ReturnType<typeof look>>) {
  expect(seen.cursor, `${name}: cursor`).toBe("not-allowed");
  expect(seen.color, `${name}: not the link colour`).not.toBe(seen.link);
  expect(seen.color, `${name}: not the primary colour`).not.toBe(seen.primary);
  expect(seen.background, `${name}: not filled with the primary colour`).not.toBe(seen.fill);
  expect(seen.underline, `${name}: not underlined like a live link`).toBe(false);
}

describe("the rail's menus and the one refused look, for a viewer", () => {
  for (const size of SIZES) {
    it(`at ${size.name}, the rail's ⋯ menu says its refusal on its own line and closes on Esc (focus back on ⋯) and on a click away`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await signIn(page);
        await openRail(page);
        await page.locator('[data-testid="rail-menu"]').click();
        const item = page.locator('[data-testid="rail-prune"]');
        await item.waitFor();
        const shape = await item.evaluate((element) => {
          const note = element.querySelector(".refused-note");
          const label = document.createRange();
          label.setStart(element.firstChild!, 0); label.setEnd(element.firstChild!, (element.firstChild!.textContent ?? "").length);
          return {
            disabled: element.getAttribute("aria-disabled"), cursor: getComputedStyle(element).cursor,
            label: element.firstChild?.textContent ?? "", note: note?.textContent ?? null,
            labelBottom: label.getBoundingClientRect().bottom, noteTop: note === null ? null : note.getBoundingClientRect().top
          };
        });
        expect(shape.disabled).toBe("true");
        expect(shape.cursor).toBe("not-allowed");
        expect(shape.label).toBe("Delete conversations older than…");
        expect(shape.note, "the reason is its own element").toBe(DELETE_REFUSED);
        expect(shape.noteTop!, "the reason starts on a line under the label").toBeGreaterThanOrEqual(shape.labelBottom - 1);
        // Esc closes it and puts focus back on its ⋯.
        await page.keyboard.press("Escape");
        expect(await page.locator('[data-testid="rail-prune"]').count(), "Esc closed the rail's menu").toBe(0);
        expect(await focusedTestId(page)).toBe("rail-menu");
        // A click away closes it.
        await page.locator('[data-testid="rail-menu"]').click();
        await item.waitFor();
        await page.locator('[data-testid="rail-title"]').click();
        expect(await page.locator('[data-testid="rail-prune"]').count(), "a click away closed the rail's menu").toBe(0);
        // A conversation's ⋯ menu: Esc gives focus back to its ⋯.
        await page.locator('[data-testid="thread-menu"]').first().click();
        await page.locator('[data-testid="thread-delete"]').waitFor();
        await page.keyboard.press("Escape");
        expect(await page.locator('[data-testid="thread-delete"]').count(), "Esc closed the row's menu").toBe(0);
        expect(await focusedTestId(page)).toBe("thread-menu");
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);

    it(`at ${size.name}, metadata Edit, Run several and New project are drawn in the one refused look`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await signIn(page);
        await openRail(page);
        await page.locator('[data-testid="thread-menu"]').first().click();
        await page.locator('[data-testid="thread-metadata-open"]').click();
        await page.locator('[data-testid="thread-metadata-edit"]').waitFor();
        expect(await page.locator('[data-testid="thread-metadata-edit"]').getAttribute("aria-disabled")).toBe("true");
        expectRefusedLook("metadata Edit", await look(page, '[data-testid="thread-metadata-edit"]'));
        // Run several, where the conversation's composer offers it.
        await page.goto(`${url}/#/t/${encodeURIComponent(threadId)}`);
        await page.waitForSelector('[data-testid="threads-rail"]', { state: "attached" });
        const runMany = page.locator('[data-testid="run-many-open"]');
        if (await runMany.count() > 0 && await runMany.first().isDisabled()) expectRefusedLook("Run several", await look(page, '[data-testid="run-many-open"]'));
        await page.goto(`${url}/#/projects`);
        // The list read first: while it loads New project sits in the header, and an empty list moves it into its own section,
        // so the button is measured where it stays.
        await page.waitForSelector('[data-testid="projects-page"][data-state="ready"]');
        await page.locator('[data-testid="project-new"]').waitFor();
        expect(await page.locator('[data-testid="project-new"]').isDisabled()).toBe(true);
        expectRefusedLook("New project", await look(page, '[data-testid="project-new"]'));
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);
  }
});
