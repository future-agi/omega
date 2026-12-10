// Every conversation ⋯ menu lies inside the window and shows all its items, at 1440 x 900 and at 390 x 844 (touch): on Home's
// conversation list (a short scroll box), the rail's "More for conversations" menu and a conversation's ⋯ menu are drawn above the
// list, not cut by it, and kept 8 px inside the window's edges; their last item ("Delete…" with its refusal on its own line) is the
// element seen at its centre. Chromium, the built `omega serve` running the Studio fixture project with a policy file that names an
// editor (Ada Lovelace, who seeds conversations) and a viewer; deterministic (keyless function models, nothing is run).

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

beforeAll(async () => {
  ws = await workspace("caller-r8-menus-viewport");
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
  // The editor starts two conversations and a run in one, so Home offers its list (Show conversations) and the viewer's list shows
  // them (its ⋯ menus show only with something to delete).
  const post = async (route: string, body: unknown) => {
    const made = await fetch(`${url}/studio/v1/${route}`, {
      method: "POST", headers: { authorization: `Bearer ${EDITOR_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    expect(made.status, await made.clone().text()).toBeLessThan(300);
    return (await made.json()) as { id: string };
  };
  await post("threads", { entryId: "wait-answer", name: "Plan change for Acme" });
  const first = await post("threads", { entryId: "wait-answer", name: "Refund for order A-1001" });
  await post(`threads/${first.id}/runs`, { input: { ask: "Which plan?" } });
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

/** The open menu's box in the window, and whether its last item and that item's refusal line are what the window shows at their centres. */
async function seen(page: Page, item: string) {
  return page.locator(`[data-testid="${item}"]`).evaluate((element) => {
    const hit = (target: Element) => {
      const box = target.getBoundingClientRect();
      const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return at !== null && (at === target || target.contains(at));
    };
    const menu = element.closest('[role="menu"]')!.getBoundingClientRect();
    const note = element.querySelector(".refused-note");
    return {
      menu: { left: menu.left, top: menu.top, right: menu.right, bottom: menu.bottom },
      view: { width: window.innerWidth, height: window.innerHeight },
      item: hit(element), note: note === null ? null : hit(note), text: note?.textContent ?? null
    };
  });
}

describe("the conversation menus lie inside the window", () => {
  for (const size of SIZES) {
    it(`at ${size.name}, on Home's conversation list, the rail's ⋯ menu and a conversation's ⋯ menu show whole, inside the window`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await page.goto(`${url}/#t=${VIEWER_KEY}`);
        await page.waitForSelector('[data-testid="caller-chip"]');
        await page.locator('[data-testid="home-history"]').first().click();
        await page.waitForSelector('[data-testid="thread-row"]');
        for (const [trigger, item] of [["rail-menu", "rail-prune"], ["thread-menu", "thread-delete"]] as const) {
          await page.locator(`[data-testid="${trigger}"]`).first().click();
          await page.locator(`[data-testid="${item}"]`).waitFor();
          await page.waitForTimeout(100);
          const got = await seen(page, item);
          const where = `${trigger} at ${size.name}: ${JSON.stringify(got.menu)}`;
          expect(got.menu.left, `${where} starts inside the window`).toBeGreaterThanOrEqual(0);
          expect(got.menu.top, `${where} starts inside the window`).toBeGreaterThanOrEqual(0);
          expect(got.menu.right, `${where} ends inside the window`).toBeLessThanOrEqual(got.view.width);
          expect(got.menu.bottom, `${where} ends inside the window`).toBeLessThanOrEqual(got.view.height);
          expect(got.item, `${where}: its last item is not cut or covered`).toBe(true);
          expect(got.text).toBe(DELETE_REFUSED);
          expect(got.note, `${where}: the refusal line is not cut or covered`).toBe(true);
          await page.keyboard.press("Escape");
          expect(await page.locator(`[data-testid="${item}"]`).count()).toBe(0);
        }
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);
  }
});
