// omega dev's bare page, a well-formed key it never issued pasted in: the card says the key was not accepted (no claim that it
// is from an earlier start), keeps .omega/studio.key and the paste guidance, and the field says it takes the link or the key.
// Chromium at 1440x900, the built omega dev on the Studio fixture project; deterministic.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Browser } from "playwright";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("tt6-dev-wrong-key");
  dev = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  dev?.child.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

it("a never-issued key is refused in neutral words and the card keeps the key file", async () => {
  const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${dev.url}/`);
  const gate = page.locator('[data-testid="gate"]');
  await expect.poll(() => gate.getAttribute("data-gate"), { timeout: 30_000 }).toBe("no-token");
  const label = (await page.locator('label[for="gate-key"]').textContent()) ?? "";
  const wrong = "Q".repeat(20) + "_-" + "z".repeat(21);
  await page.locator('[data-testid="gate-key"]').fill(wrong);
  await page.locator('[data-testid="gate-primary"]').click();
  await expect.poll(() => gate.getAttribute("data-gate"), { timeout: 15_000 }).toBe("rejected");
  const problem = page.locator('[data-testid="gate-problem"]');
  await problem.waitFor({ timeout: 15_000 });
  expect(await problem.textContent()).toContain("That key was not accepted.");
  const card = (await gate.textContent()) ?? "";
  expect(card, "no claim the key is from an earlier start").not.toContain("earlier start");
  expect(card, "no claim it needs the current key").not.toContain("current Studio key");
  expect(card, "the refused card keeps the key file").toContain(".omega/studio.key");
  expect(card, "the refused card keeps the paste guidance").toContain("paste the link");
  const after = (await page.locator('label[for="gate-key"]').textContent()) ?? "";
  expect(/link/i.test(after) && /key/i.test(after), "refused card's label names the link and the key").toBe(true);
  expect(/link/i.test(label) && /key/i.test(label), "first card's label names the link and the key").toBe(true);
  await context.close();
}, 120_000);
