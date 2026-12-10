// The assistant picker's graded issues through the BUILT `omega dev`, in Chromium at 1440x900 and 390x844: a visible
// "Assistant" label with the entry's display name, one name for the sheet's link, the assistant on the agent node, "New runs
// use" in every state, the Chat | Graph toggle whole, the Name error under its field, Delete and Keep as buttons with a
// "Deleted" note, and (phone) one Run settings summary row that opens the assistant choice, with the new assistant's actions in view
// after Save.
//   pnpm --filter @omega/studio-ui exec vitest run --dir e2e e2e/assistant-graded.spec.ts

import { mkdir, rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, showRunSettings, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = process.env["ASSISTANT_GRADED_SHOTS"];

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  const phone = viewport.width < 600;
  describe(`assistant picker graded issues at ${viewport.width} px`, () => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let watched: WatchedContext;
    let page: Page;
    beforeAll(async () => {
      ws = await workspace(`assistant-graded-${viewport.width}`);
      dev = await startDev(ws.project, ws.env);
      browser = await launchEngine("chromium", ws.env);
      watched = await watchedContext(browser, { viewport });
      page = await watched.context.newPage();
      if (SHOTS !== undefined) await mkdir(SHOTS, { recursive: true });
    }, 120_000);
    afterAll(async () => {
      dev?.child.kill("SIGKILL");
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    }, 60_000);

    const shot = async (name: string) => { if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/${viewport.width}-${name}.png` }); };
    const visible = (selector: string) => page.locator(selector).filter({ visible: true }).first();
    const openEntry = async (entry: string, query = "") => {
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.locator(S.entryRow(entry)).click();
      if (query !== "") await page.goto(`${page.url().split("#")[0]}${page.url().includes("?") ? "&" : "?"}${query}`);
      await showRunSettings(page);
      await visible(phone ? '[data-testid="run-settings-summary"]' : '[data-testid="preset-picker"]').waitFor();
    };
    // On a phone the Run settings are one summary row; it opens the sheet holding the assistant choice (and Done closes it).
    const openSettings = async () => {
      if (phone && await page.locator('[data-testid="run-settings-summary"]').getAttribute("aria-expanded") !== "true") {
        await page.locator('[data-testid="run-settings-summary"]').click();
      }
      await visible('[data-testid="preset-picker"]').waitFor();
    };
    const closeSettings = async () => { if (phone) await page.locator('[data-testid="run-settings-close"]').click(); };
    const openSheet = async () => {
      await openSettings();
      await visible('[data-testid="presets-open"]').click();
      await page.waitForSelector('[data-testid="preset-sheet"]');
    };

    // The first open of each width loads the page cold (over 5 s under load), so it has the 60 s its siblings have.
    it("the bar names the picker and the graph's own assistant by the entry's display name, and says which assistant new runs use", async () => {
      await openEntry("support");
      await shot("1-chat-bar");
      if (phone) {
        const row = await visible('[data-testid="run-settings-summary"]').textContent() ?? "";
        expect(row.includes("Support's own agent"), "run-settings-summary: the entry's display name").toBe(true);
        expect(row.includes("support's own agent"), "run-settings-summary: not the entry's id").toBe(false);
        await openSettings();
        await shot("1b-run-settings");
      }
      const shown = await visible('[data-testid="preset-picker"]').textContent() ?? "";
      expect(shown.includes("Support's own agent"), "preset-picker: the entry's display name").toBe(true);
      expect(shown.includes("support's own agent"), "preset-picker: not the entry's id").toBe(false);
      expect(await visible(".preset-label").textContent() === "Agent", ".preset-label").toBe(true);
      expect((await visible(".preset-new-runs").textContent() ?? "").includes("New runs use Support's own agent"), ".preset-new-runs: the graph's own agent").toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      await closeSettings();
      for (const segment of await page.locator(".chat-bar .mode-segment").all()) {
        expect(await segment.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      }
    }, 60_000);

    it("one name, Assistants, opens the sheet from the chat bar and from the Graph view", async () => {
      await openEntry("support");
      await openSettings();
      expect(await visible('[data-testid="presets-open"]').textContent()).toBe("Agents");
      await visible('[data-testid="presets-open"]').click();
      await page.waitForSelector('[data-testid="preset-sheet"]');
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="preset-sheet"]', { state: "detached" });
      await closeSettings();
      await page.locator(".mode-segment", { hasText: "Graph" }).first().click();
      const link = page.locator('[data-testid="story-action-settings"]').filter({ visible: true }).first();
      await link.waitFor();
      expect(await link.textContent()).toMatch(/^Agents/);
      await shot("2-graph");
      await link.click();
      await page.waitForSelector('[data-testid="preset-sheet"]');
      await page.keyboard.press("Escape");
    }, 60_000);

    it("the agent node names the assistant in the Graph view", async () => {
      await openEntry("support");
      await page.locator(".mode-segment", { hasText: "Graph" }).first().click();
      // On a phone Map is a choice of the header's Story | Map radio group (app/ViewToggle.tsx), not a lone button.
      if (phone) await page.getByRole("radio", { name: "Map", exact: true }).click();
      await page.waitForSelector('[data-testid="node-assistant"]');
      await shot("8-node");
      expect(await page.locator('[data-testid="node-assistant"]').first().textContent()).toContain("Agent: Support's own agent");
    }, 60_000);

    it("Name the assistant. sits under the Name field; Save lists the assistant with its actions in view; Delete and Keep are buttons and Deleted is said", async () => {
      await openEntry("support");
      await openSheet();
      await page.locator('[data-testid="preset-new"]').click();
      await page.locator('[data-testid="preset-save"]').click();
      const problem = page.locator('#preset-name-problem');
      await problem.waitFor();
      expect((await problem.textContent() ?? "").includes("Name the agent."), "#preset-name-problem").toBe(true);
      const name = await page.locator('[data-testid="preset-name"]').boundingBox();
      const said = await problem.boundingBox();
      expect(said!.y).toBeGreaterThanOrEqual(name!.y + name!.height - 2);
      expect(said!.y - (name!.y + name!.height)).toBeLessThan(60);
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("preset-name");
      await shot("3-name-error");
      await page.locator('[data-testid="preset-name"]').fill("Phone assistant with a fairly long descriptive name");
      await page.locator('[data-testid="preset-instructions"]').fill("Persona: Ada. Answer briefly.");
      await page.locator('[data-testid="preset-save"]').click();
      await page.waitForSelector('[data-testid="preset-detail"]');
      const sheet = await page.locator('[data-testid="preset-sheet"]').boundingBox();
      for (const id of ["preset-edit", "preset-default", "preset-delete"]) {
        const box = await page.locator(`[data-testid="${id}"]`).boundingBox();
        expect(box, id).not.toBeNull();
        expect(box!.y, `${id} starts inside the sheet`).toBeGreaterThanOrEqual(sheet!.y);
        expect(box!.y + box!.height, `${id} ends inside the window`).toBeLessThanOrEqual(Math.min(sheet!.y + sheet!.height, viewport.height));
      }
      await shot("4-saved");
      await page.locator('[data-testid="preset-delete"]').click();
      const keep = page.locator('[data-testid="preset-delete-keep"]');
      const confirm = page.locator('[data-testid="preset-delete-confirm"]');
      expect(await keep.evaluate((node) => node.tagName)).toBe("BUTTON");
      expect(await confirm.evaluate((node) => node.tagName)).toBe("BUTTON");
      expect((await confirm.boundingBox())!.height).toBeGreaterThanOrEqual(phone ? 44 : 28);
      await shot("5-delete-confirm");
      await confirm.click();
      await page.locator('[data-testid="preset-deleted"]').waitFor();
      expect((await page.locator('[data-testid="preset-deleted"]').textContent() ?? "").includes("Deleted"), "preset-deleted").toBe(true);
      // The graph's own assistant: Delete is shown disabled with its reason.
      await page.locator('[data-testid="preset-row"][data-preset-id=""]').click();
      const own = page.locator('[data-testid="preset-delete-own"]');
      expect(await own.isDisabled()).toBe(true);
      expect(await own.getAttribute("title")).toContain("graph's own code");
      await shot("6-own");
      expect(watched.violations).toEqual([]);
    }, 90_000);

    it("the note names the assistant just chosen, even when it is not the default", async () => {
      await openEntry("support");
      await openSheet();
      await page.locator('[data-testid="preset-new"]').click();
      await page.locator('[data-testid="preset-name"]').fill("Ada");
      await page.locator('[data-testid="preset-instructions"]').fill("Persona: Ada. Answer briefly.");
      await page.locator('[data-testid="preset-save"]').click();
      await page.waitForSelector('[data-testid="preset-detail"]');
      await page.locator('[data-testid="preset-sheet-close"]').click();
      if (phone) {
        await closeSettings();
        expect((await visible('[data-testid="run-settings-summary"]').textContent() ?? "").includes("Ada"), "run-settings-summary: the default assistant").toBe(true);
        await openSettings();
      }
      expect((await visible(".preset-new-runs").textContent() ?? "").includes("New runs use Ada"), ".preset-new-runs: the default assistant").toBe(true);
      await shot("7-new-runs-use");
    }, 60_000);
  });
}
