// Two things between Home, Chat and Graph, in a real browser against the built omega dev: what was typed on an agent's card is in
// the message box after Open, and goes with the person through Back, Forward and Chat | Graph until it is sent; and a reply with a heading, a list and bold words looks the same in Chat as in Graph, while the
// person's own message stays as it was typed. Function models only.
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import {
  e2eEngines,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
beforeAll(async () => {
  ws = await workspace("typed-text-and-answer");
  server = await startDev(ws.project, ws.env);
}, 120_000);
afterAll(async () => {
  server?.child.kill("SIGKILL");
  await server?.exited;
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});
const card = (page: Page, id: string) =>
  page.locator(`[data-testid="agent-card"][data-entry-id="${id}"]`);

describe.each(e2eEngines())("Home, Chat and Graph in %s", (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchEngine(engine, ws.env);
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it("text typed on a card is in the box after Open, by the button and by the name, back on the card after Back, and in the box again", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    try {
      await page.goto(server.link);
      for (const [entry, way, box] of [
        ["support", "card-open", "chat-input"],
        ["support", "entry-row", "chat-input"],
        ["router", "card-open", "composer-message"],
      ] as const) {
        await card(page, entry).getByTestId("ask-box").fill(`A question for ${entry} by ${way}`);
        await card(page, entry).getByTestId(way).click();
        const typed = `A question for ${entry} by ${way}`;
        const inBox = (id: string) =>
          expect.poll(() => page.getByTestId(id).inputValue(), { timeout: 15_000 }).toBe(typed);
        const onCard = () =>
          expect.poll(() => card(page, entry).getByTestId("ask-box").inputValue());
        await inBox(box);
        await page.goBack();
        await onCard().toBe(typed);
        await page.goForward();
        await inBox(box);
        if (box === "chat-input") {
          await page.getByTestId("mode-graph").click();
          await inBox("composer-message");
          await page.getByTestId("mode-chat").click();
          await inBox(box);
        }
        // Sent, it is nowhere any more.
        await page.getByTestId(box).press("Enter");
        await expect.poll(() => page.getByTestId(box).inputValue(), { timeout: 15_000 }).toBe("");
        await page.goto(`${server.url}/#/`);
        await onCard().toBe("");
      }
      expect([watched.errors, watched.violations, watched.elsewhere]).toEqual([[], [], []]);
    } finally {
      await watched.context.close();
    }
  }, 90_000);

  it("a reply has its list and bold words in Chat as in Graph; the message stays as typed, and no HTML is read", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    try {
      await page.goto(server.link);
      await card(page, "support").getByTestId("card-open").click();
      const said = "a letter:\n\n## Returns\n\n- first **thing**\n- <img src=x onerror=alert(1)>";
      await page.getByTestId("chat-input").fill(said);
      await page.getByTestId("chat-send").click();
      const reply = page.locator('[data-testid="chat-message"][data-role="agent"]').last();
      await expect
        .poll(() => reply.getAttribute("data-status"), { timeout: 30_000 })
        .toBe("succeeded");
      const shape = (selector: string) =>
        page
          .locator(selector)
          .last()
          .evaluate((element) => ({
            headings: [...element.querySelectorAll(".markdown-heading")].map(
              (item) => item.textContent,
            ),
            items: [...element.querySelectorAll("li")].map((item) => item.textContent),
            bold: [...element.querySelectorAll(":scope li strong")].map((item) => item.textContent),
            pictures: element.querySelectorAll("img").length,
          }));
      const inChat = await shape(
        '[data-testid="chat-message"][data-role="agent"] [data-testid="chat-text"]',
      );
      expect(inChat).toEqual({
        headings: ["Returns"],
        items: ["first thing", "<img src=x onerror=alert(1)>"],
        bold: ["thing"],
        pictures: 0,
      });
      expect(
        await page
          .locator('[data-testid="chat-message"][data-role="user"] [data-testid="chat-text"]')
          .last()
          .textContent(),
      ).toBe(said);
      await page.getByTestId("mode-graph").click();
      await expect.poll(() => page.locator(".story-pane .markdown li").count()).toBe(2);
      expect(await shape(".story-pane .markdown")).toEqual(inChat);
      expect([watched.errors, watched.violations, watched.elsewhere]).toEqual([[], [], []]);
    } finally {
      await watched.context.close();
    }
  }, 90_000);
});
