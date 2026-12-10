import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const P = {
  open: '[data-testid="presets-open"]', sheet: '[data-testid="preset-sheet"]',
  asWritten: '[data-testid="preset-row"][data-preset-id=""]', newPreset: '[data-testid="preset-new"]',
  name: '[data-testid="preset-name"]', editor: '[data-testid="preset-context-editor"]',
  save: '[data-testid="preset-save"]', problem: '[data-testid="preset-problem"]',
  detail: '[data-testid="preset-detail"]', edit: '[data-testid="preset-edit"]', raw: '[data-testid="preset-context"]'
} as const;
const PRESETS = "/studio/v1/entries/support/presets";
const UNAVAILABLE = "This entry does not expose its memory store here.";

interface Preset {
  readonly id: string;
  readonly name: string;
  readonly activeVersion: number;
  readonly versions: ReadonlyArray<{ readonly version: number; readonly config: { readonly context?: unknown } }>;
}
interface PresetCatalog { readonly presets: readonly Preset[] }
interface MemoryRecord {
  readonly id: string;
  readonly scope: string;
  readonly content: string;
  readonly tags: readonly string[];
}
type RunMemory = { readonly available: false; readonly reason: string } | {
  readonly available: true;
  readonly records: readonly MemoryRecord[];
  readonly writableScopes?: readonly string[];
};

/** Read-only cross-checks use the same origin as the page; every write comes from a clicked control. */
async function readRoute<T>(page: Page, dev: DevServer, route: string): Promise<T> {
  const result: unknown = await page.evaluate(async ({ route, token }) => {
    const response = await fetch(route, { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
    if (!response.ok) throw new Error(`GET ${route}: ${response.status}`);
    return response.json();
  }, { route, token: dev.token });
  return result as T;
}

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");

async function openMemory(page: Page) {
  await page.locator(S.runMenu).click();
  await page.getByRole("menuitem", { name: "Memory", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Memory", exact: true });
  await drawer.waitFor({ state: "visible" });
  return drawer;
}

async function reopenMemory(page: Page, runId: string) {
  await page.getByRole("dialog", { name: "Memory", exact: true }).getByRole("button", { name: "Close memory", exact: true }).click();
  await page.reload();
  await expect.poll(() => page.locator(S.runStatus).getAttribute("data-status"), { timeout: 30_000 }).toBe("succeeded");
  expect(runIdOf(page)).toBe(runId);
  return openMemory(page);
}

describe("Preset context and run memory in Chromium", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("preset-memory-clicks-chromium");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function fromHome(entryId: string, check: (page: Page) => Promise<void>): Promise<void> {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    try {
      await page.goto(dev.link);
      await page.locator(S.entriesHome).waitFor({ state: "visible" });
      await page.locator(S.entryRow(entryId)).click();
      await check(page);
      expect(watched.elsewhere).toEqual([]);
      expect(watched.violations).toEqual([]);
      expect(watched.errors).toEqual([]);
    } finally {
      await watched.context.close();
    }
  }

  it("rejects an empty required context choice, saves corrected typed fields, and shows the saved context as JSON", async () => {
    await fromHome("support", async (page) => {
      await page.locator(P.open).click();
      const sheet = page.locator(P.sheet);
      await sheet.waitFor({ state: "visible" });
      const before = await readRoute<PresetCatalog>(page, dev, PRESETS);
      await sheet.locator(P.asWritten).click();
      await sheet.locator(P.newPreset).click();
      const name = "Typed support context";
      await sheet.locator(P.name).fill(name);
      const context = sheet.locator(P.editor);
      expect(await context.getAttribute("data-mode")).toBe("form");
      expect(await context.locator(P.raw).count()).toBe(0);
      const tier = context.getByLabel("tier (required)", { exact: true });
      const locale = context.getByLabel("locale (optional)", { exact: true });
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === PRESETS) writes.push(request.method());
      });

      // Clearing a valid choice must not save the previous valid context instead of the visible draft.
      await tier.selectOption({ label: "free" });
      await locale.fill("en-GB");
      await tier.selectOption("");
      await expect.poll(() => tier.getAttribute("aria-invalid")).toBe("true");
      await context.getByRole("alert").waitFor({ state: "visible" });
      expect(await context.getByRole("alert").textContent()).toBe("Choose tier (required).");
      await sheet.locator(P.save).click();
      await expect.poll(() => sheet.locator(P.problem).textContent()).toBe("Choose tier (required).");
      expect((await readRoute<PresetCatalog>(page, dev, PRESETS)).presets).toEqual(before.presets);
      expect(writes).toEqual([]);
      expect(await context.getAttribute("data-mode")).toBe("form");

      const typed = { tier: "pro", locale: "en-GB" };
      await tier.selectOption({ label: typed.tier });
      await expect.poll(() => tier.getAttribute("aria-invalid")).toBe("false");
      expect(await context.getByRole("alert").count()).toBe(0);
      await sheet.locator(P.save).click();
      const detail = sheet.locator(P.detail);
      await detail.getByRole("heading", { name, exact: true }).waitFor({ state: "visible" });
      expect(writes).toHaveLength(1);
      const catalog = await readRoute<PresetCatalog>(page, dev, PRESETS);
      const matches = catalog.presets.filter((preset) => preset.name === name);
      expect(catalog.presets).toHaveLength(before.presets.length + 1);
      expect(matches).toHaveLength(1);
      const preset = matches[0]!;
      expect(preset.id).toBe(await detail.getAttribute("data-preset-id"));
      expect(preset.activeVersion).toBe(1);
      expect(preset.versions).toHaveLength(1);
      expect(preset.versions[0]!.config.context).toEqual(typed);
      const saved = await readRoute<Preset>(page, dev, `/studio/v1/presets/${encodeURIComponent(preset.id)}`);
      expect(saved.versions.find((version) => version.version === saved.activeVersion)?.config.context).toEqual(typed);

      // Reopen the saved setting, rather than inspecting the unsaved form's buffer.
      await detail.locator(P.edit).click();
      await context.waitFor({ state: "visible" });
      expect(await context.getAttribute("data-mode")).toBe("form");
      expect(await locale.inputValue()).toBe(typed.locale);
      await context.getByRole("button", { name: "Raw JSON", exact: true }).click();
      await expect.poll(() => context.getAttribute("data-mode")).toBe("raw");
      expect(JSON.parse(await context.locator(P.raw).inputValue())).toEqual(typed);
    });
  }, 90_000);

  it.each([
    { entryId: "tree", label: "Version", value: "2.4.0" },
    { entryId: "society", label: "Deadline (days)", value: "14" }
  ])("opens memory from the $entryId run menu and lists what the run's memory route reports, or its unavailable reason", async ({ entryId, label, value }) => {
    await fromHome(entryId, async (page) => {
      const entry = page.locator(`[data-testid="entry-view"][data-entry-kind="${entryId}"]`);
      await entry.waitFor({ state: "visible" });
      const input = page.locator(S.inputEditor);
      await input.waitFor({ state: "visible" });
      expect(await input.getAttribute("data-mode")).toBe("form");
      await input.getByLabel(label, { exact: true }).fill(value);
      await page.locator(S.runSubmit).click();
      await expect.poll(() => page.locator(S.runStatus).getAttribute("data-status"), { timeout: 60_000 }).toBe("succeeded");
      const runId = runIdOf(page);
      expect(runId).not.toBeNull();
      if (runId === null || runId === "") throw new Error("The completed run has no run id in its URL.");
      expect(new URL(page.url()).hash).toMatch(/^#\/(?:t|e)\//);
      const route = `/studio/v1/runs/${encodeURIComponent(runId)}/memory`;
      const drawer = await openMemory(page);
      const memory = await readRoute<RunMemory>(page, dev, route);
      if (!memory.available) {
        expect(memory.reason).toBe(UNAVAILABLE);
        await drawer.getByText(UNAVAILABLE, { exact: true }).waitFor({ state: "visible" });
        expect(await drawer.getByRole("button", { name: "Add memory", exact: true }).count()).toBe(0);
        const reopened = await reopenMemory(page, runId);
        await reopened.getByText(UNAVAILABLE, { exact: true }).waitFor({ state: "visible" });
        expect(await readRoute<RunMemory>(page, dev, route)).toEqual(memory);
        console.info(`[memory] ${entryId}: unavailable; asserted the drawer reason, no memory added.`);
        return;
      }

      // The drawer lists exactly the records the run's memory route reports.
      const count = memory.records.length;
      await drawer.getByRole("status").filter({ hasText: `${count} of ${count}` }).waitFor({ state: "visible" });
      if (count === 0) await drawer.getByText("No memories for this conversation yet.", { exact: true }).waitFor({ state: "visible" });
      else for (const record of memory.records) await drawer.getByText(record.content, { exact: true }).first().waitFor({ state: "visible" });
      const reopened = await reopenMemory(page, runId);
      await reopened.getByRole("status").filter({ hasText: `${count} of ${count}` }).waitFor({ state: "visible" });
      console.info(`[memory] ${entryId}: opened from the run menu and listed ${count} record(s), matching GET memory.`);
    });
  }, 120_000);
});
