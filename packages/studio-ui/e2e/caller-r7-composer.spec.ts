// A caller whose role may not run an agent is not handed a box that takes typing and then does nothing on Enter. For a viewer
// (every write refused with a 403 reason), the ask box on Home's agent card and the agent's Chat composer are read-only, say
// "Your role can't run agents or send messages" on a line of their own, keep nothing that is typed, send nothing on Enter, and their send
// control is off with a not-allowed cursor (never the busy progress cursor). An editor (Ada Lovelace) types into both, and her
// Send is never drawn busy while idle. At 1440 x 900 and at 390 x 844 (touch). Chromium, the built `omega serve` running the
// Studio fixture project with a policy file that names both callers; deterministic (keyless function models, nothing is sent).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const VIEWER_KEY = "sk-vera-0001";
const EDITOR_KEY = "sk-ada-0001";
const WORDS = "Your role can't run agents or send messages";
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
  ws = await workspace("caller-r7-composer");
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

const CARD = '[data-testid="agent-card"][data-entry-id="support"]';

/** What a person can tell about a field and its send control: read-only or not, what it holds, and how its send is drawn. */
async function look(page: Page, field: string, send: string, around: string) {
  return page.evaluate(({ field, send, around }) => {
    const box = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(field)!;
    const button = document.querySelector<HTMLButtonElement>(send)!;
    const area = document.querySelector(around)!;
    // A line of its own: an element whose whole text is the reason, not words run into another sentence.
    const lines = [...area.querySelectorAll<HTMLElement>("p, span, div")].filter((element) => (element.textContent ?? "").trim() === "Your role can't run agents or send messages");
    return {
      readOnly: box.readOnly || box.disabled,
      ariaReadOnly: box.getAttribute("aria-readonly"),
      value: box.value,
      sendDisabled: button.disabled,
      sendCursor: getComputedStyle(button).cursor,
      ownLine: lines.length > 0
    };
  }, { field, send, around });
}

async function sign(page: Page, key: string): Promise<void> {
  await page.goto(`${url}/#t=${key}`);
  await page.waitForSelector('[data-testid="caller-chip"]');
  await page.waitForSelector(`${CARD} [data-testid="ask-box"]`);
}

describe("a viewer's composers are read-only and say why; an editor's take typing", () => {
  for (const size of SIZES) {
    it(`at ${size.name}, the viewer's Home ask box and Chat composer keep nothing typed, send nothing and say "${WORDS}"`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      const writes: string[] = [];
      // POST /studio/v1/threads/count only reads (the conversations rail's count), so it is not a write.
      page.on("request", (request) => {
        const pathname = new URL(request.url()).pathname;
        if (request.method() === "POST" && /\/studio\/v1\/(threads|runs)/.test(pathname) && pathname !== "/studio/v1/threads/count") writes.push(pathname);
      });
      try {
        await sign(page, VIEWER_KEY);
        // Home: the agent card's ask box.
        const ask = page.locator(`${CARD} [data-testid="ask-box"]`);
        await ask.click();
        await page.keyboard.type("hello");
        await page.keyboard.press("Enter");
        const home = await look(page, `${CARD} [data-testid="ask-box"]`, `${CARD} [data-testid="ask-send"]`, CARD);
        expect(home, "the Home ask box").toEqual({ readOnly: true, ariaReadOnly: "true", value: "", sendDisabled: true, sendCursor: "not-allowed", ownLine: true });
        // The agent's Chat composer.
        await page.locator(`${CARD} [data-testid="entry-row"]`).click();
        await page.waitForSelector('[data-testid="chat-input"]');
        await page.locator('[data-testid="chat-input"]').click();
        await page.keyboard.type("try sending");
        await page.keyboard.press("Enter");
        const chat = await look(page, '[data-testid="chat-input"]', '[data-testid="chat-send"]', '[data-testid="chat-composer"]');
        expect(chat, "the Chat composer").toEqual({ readOnly: true, ariaReadOnly: "true", value: "", sendDisabled: true, sendCursor: "not-allowed", ownLine: true });
        expect(writes, "nothing was sent").toEqual([]);
      } finally { await watched.context.close(); }
    }, 90_000);

    it(`at ${size.name}, Ada's Home ask box and Chat composer take typing and her Send is not drawn busy`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await sign(page, EDITOR_KEY);
        await page.locator(`${CARD} [data-testid="ask-box"]`).click();
        await page.keyboard.type("hello");
        const home = await look(page, `${CARD} [data-testid="ask-box"]`, `${CARD} [data-testid="ask-send"]`, CARD);
        expect(home, "Ada's Home ask box").toMatchObject({ readOnly: false, ariaReadOnly: null, value: "hello", sendDisabled: false, ownLine: false });
        await page.locator(`${CARD} [data-testid="ask-box"]`).fill("");
        await page.locator(`${CARD} [data-testid="entry-row"]`).click();
        await page.waitForSelector('[data-testid="chat-input"]');
        await page.locator('[data-testid="chat-input"]').click();
        await page.keyboard.type("draft");
        await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.disabled === false);
        const chat = await look(page, '[data-testid="chat-input"]', '[data-testid="chat-send"]', '[data-testid="chat-composer"]');
        expect(chat, "Ada's Chat composer").toMatchObject({ readOnly: false, ariaReadOnly: null, value: "draft", sendDisabled: false, ownLine: false });
        expect(chat.sendCursor, "an idle Send is not drawn busy").not.toBe("progress");
      } finally { await watched.context.close(); }
    }, 90_000);
  }
});
