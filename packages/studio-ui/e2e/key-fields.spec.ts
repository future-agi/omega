// The sheets that ask for a key of another service: "Support needs a model" (a provider's key) and "Open a deployment chat" (the
// deployment's key) mask what is pasted and show it on Show, as the page's own key card does (tt6-key-field-phone). On a phone each
// field is 44 px high with 16 px text and stays inside its sheet. Chromium, the built omega dev; only the credential check is scripted.
import { writeFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StudioModelNeed } from "../src/add-model/model-access.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const example = "Where is order 42?";
const need: StudioModelNeed = {
  entryId: "support",
  ready: false,
  model: "openai:gpt-5-mini",
  provider: { id: "openai", name: "OpenAI", keyLabel: "OpenAI API key", credential: "api-key" },
  alternatives: [{ model: "anthropic:claude-sonnet-4-6", variable: "ANTHROPIC_API_KEY" }],
  setupCommand: null,
};
let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("key-fields");
  await writeFile(
    path.join(ws.project, "omega.studio.json"),
    JSON.stringify({
      name: "Key fields",
      entries: [
        {
          id: "support",
          kind: "agent",
          module: "./entries/support.ts",
          export: "support",
          label: "Support",
          inputSchema: { type: "string", examples: [example] },
        },
      ],
    }),
  );
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  dev?.child.kill("SIGKILL");
  await browser?.close();
  await dev?.exited;
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const SHEETS = [
  {
    sheet: "Support needs a model",
    field: "add-model-key",
    open: async (page: Page) => {
      await page.getByRole("button", { name: example, exact: true }).click();
    },
  },
  {
    sheet: "Open a deployment chat",
    field: "import-thread-key",
    open: async (page: Page) => {
      await page.evaluate(() => {
        location.hash = "#/e/support";
      });
      const chats = page
        .locator('[data-testid="header-conversations"], [data-testid="rail-toggle"]')
        .filter({ visible: true })
        .first();
      const link = page.getByTestId("thread-import-open").filter({ visible: true });
      await chats.or(link).first().waitFor();
      if ((await link.count()) === 0) await chats.click();
      await link.click();
    },
  },
] as const;

describe.each([
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
])("a key field at $width x $height", (viewport) => {
  it.each(SHEETS)(
    "$sheet: Show shows the pasted key and Hide masks it",
    async ({ field, open }) => {
      const phone = viewport.width < 600;
      const watched = await watchedContext(browser, {
        viewport,
        ...(phone ? { hasTouch: true, isMobile: true } : {}),
      });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      try {
        await page.route(`${dev.url}/studio/v1/info`, async (route) => {
          const response = await route.fetch(),
            info = await response.json();
          await route.fulfill({
            response,
            json: {
              ...info,
              capabilities: [...new Set([...info.capabilities, "model-keys", "model-key-status"])],
            },
          });
        });
        await page.route(`${dev.url}/studio/v1/entries/support/model-need`, (route) =>
          route.fulfill({ json: need }),
        );
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
        await open(page);
        const input = page.getByTestId(field),
          show = page.getByTestId(`${field}-show`);
        await input.fill("not-a-real-key");
        expect([await input.getAttribute("type"), await show.textContent()]).toEqual([
          "password",
          "Show",
        ]);
        await show.click();
        expect([await input.getAttribute("type"), await show.textContent()]).toEqual([
          "text",
          "Hide",
        ]);
        const drawn = await input.evaluate((element) => {
          const box = element.getBoundingClientRect(),
            sheet = element.closest('[role="dialog"]')!,
            inner = sheet.getBoundingClientRect();
          const button = element.parentElement!.querySelector("button")!.getBoundingClientRect(),
            style = getComputedStyle(element);
          return {
            height: box.height,
            font: parseFloat(style.fontSize),
            past: box.right - (inner.right - parseFloat(getComputedStyle(sheet).paddingRight)),
            show: Math.min(button.width, button.height),
            underShow: button.left < box.right - parseFloat(style.paddingRight),
            sideways: sheet.scrollWidth - sheet.clientWidth,
          };
        });
        expect(drawn.past, "past the sheet's edge").toBeLessThanOrEqual(0.5);
        expect(drawn.sideways, "the sheet scrolls sideways").toBeLessThanOrEqual(0);
        expect(drawn.underShow, "the key runs under Show").toBe(false);
        if (phone) {
          expect(drawn.height).toBeGreaterThanOrEqual(44);
          expect(drawn.show).toBeGreaterThanOrEqual(44);
          expect(drawn.font).toBeGreaterThanOrEqual(16);
        }
        await show.click();
        expect(await input.getAttribute("type")).toBe("password");
        expect(await input.inputValue()).toBe("not-a-real-key");
      } finally {
        await watched.context.close();
      }
    },
    60_000,
  );
});
