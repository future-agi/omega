// Lane STUDIO-S2-POLISH, items 5, 8 and 9 of the carried Studio S2 items (the narrow widths and the field looks), each
// proved end to end in Chromium, Firefox and WebKit against the BUILT `omega dev` (s2-polish.ts; scripted, keyless).
// Each test was red on its item's parent commit:
//   5. below 1280 the run record, Timing and the conversations list are there: at 1024 Timing and the run record open as
//      a 480 px sheet beside the story (never over it or the composer, which still sends), the list beside the story; at
//      390 each opens in the story's place with a way back; nothing sideways, within 13; light and dark;
//   8. Timing never breaks a step's or a call's name mid-word: at 390 and in the 480 px sheet at 1024, light and dark;
//      8b. nor a tool call's arguments (the loop sample's read_verdict: an opening quote was left at a line's end), at 390
//      and 1440, light and dark; a word is any run of non-space characters, in a row's name and in its times;
//   9. in dark, the gear's Model and Temperature fields (and the conversations' search) have the page's field fill, the
//      Instructions box's, never the browser's own grey; the same in light.

import { describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import { AT_REST_BUDGET, CHATS_LIST_BUDGET, density } from "./density.js";
import { e2eEngines, type EngineName } from "./harness.js";
import { cutWords, PHONE, polishBlock, sideways, TABLET, WIDE } from "./s2-polish.js";
import { loopWorkspace } from "./s2-graph.js";
import { showMap, startRun, waitForRun } from "./u3-map.js";

describe.each(e2eEngines())("STUDIO-S2-POLISH below 1280 in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  const { found, openPage, finish, shot, ask } = polishBlock(engine, "s2-polish-narrow");

  /** Rects of the story column, the map pane and the composer (null when out of sight). */
  const panes = (page: Page) => page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (element === null || element.closest("[hidden]") !== null) return null;
      const box = element.getBoundingClientRect();
      return box.width === 0 ? null : { left: Math.round(box.left), right: Math.round(box.right), top: Math.round(box.top), bottom: Math.round(box.bottom) };
    };
    return { story: rect('[data-testid="entry-view"] .story-pane'), map: rect('[data-testid="map-pane"]'), composer: rect(".composer"),
      drawer: rect('[data-testid="audit-drawer"]'), rail: rect('[data-testid="threads-rail"][data-open="true"]') };
  });

  /** Shoots the state in light, then dark, and checks nothing runs sideways in either. */
  async function bothThemes(page: Page, name: string): Promise<void> {
    const width = page.viewportSize()!.width;
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(150);
      expect(await sideways(page, width), `${name}: sideways at ${width} in ${theme}`).toBeLessThanOrEqual(0);
      await shot(page, `${name}-${width}-${theme}`);
    }
    await page.emulateMedia({ colorScheme: "light" });
  }

  async function within(page: Page, name: string): Promise<void> {
    await page.mouse.move(2, 2);
    await page.waitForTimeout(250);
    const counted = await density(page, { chatsOpened: name.startsWith("conversations") });
    found[`5-${name}-density`] = counted;
    // Within the budget with one to spare (item 4: a state at exactly 14 has no room for anything).
    expect(counted.count, `${name}: ${counted.counted.join(" | ")}`).toBeLessThanOrEqual(AT_REST_BUDGET - 1);
    expect(counted.chats.length, `${name}, the chats list: ${counted.chats.join(" | ")}`).toBeLessThanOrEqual(CHATS_LIST_BUDGET);
  }

  it("5. below 1280: the run record, Timing and the conversations list; a 480 px sheet at 1024, the story's place at 390", async () => {
    const { watched, page } = await openPage("#/e/router", TABLET);
    await ask(page, "Where is my order A-1001?", 1);
    await page.locator('[data-testid="composer-message"]').blur();
    await page.locator(S.turnMenu).last().click();
    const offered = await page.locator('[data-testid^="turn-action-"]').evaluateAll((items) => items.map((item) => item.getAttribute("data-testid")));
    found["5-menu-1024"] = offered;
    expect(offered.filter((id) => ["turn-action-record", "turn-action-timing", "turn-action-conversations"].includes(id!)), "⋯ at 1024")
      .toEqual(["turn-action-record", "turn-action-timing", "turn-action-conversations"]);
    await page.keyboard.press("Escape");
    // Timing: a 480 px sheet at the story's right; the story and its composer in view beside it, never under it.
    await turnAction(page, "timing");
    await page.waitForSelector('[data-testid="timing-view"] [data-testid="trace-span"]');
    const timing = await panes(page);
    found["5-timing-1024"] = timing;
    expect(timing.map === null ? null : timing.map.right - timing.map.left, "Timing's sheet is 480 px").toBe(480);
    expect([timing.story !== null, timing.map!.right, timing.story!.right <= timing.map!.left, timing.composer!.right <= timing.map!.left],
      "the story beside the sheet, its composer clear of it").toEqual([true, 1024, true, true]);
    expect(await page.locator('[data-testid="sheet-close"]').isVisible(), "the sheet's own Close").toBe(true);
    await within(page, "timing-1024");
    await bothThemes(page, "5-timing-sheet");
    // The composer still sends with the sheet open (P10: Send works).
    await ask(page, "And A-1002?", 2);
    await page.locator('[data-testid="composer-message"]').blur();
    if (await page.locator('[data-testid="sheet-close"]').count() > 0) await page.locator('[data-testid="sheet-close"]').click();
    await expect.poll(async () => (await panes(page)).map, { message: "the sheet closes" }).toBeNull();
    // The run record: the same sheet, its drawer on it; its own close gives the story its width back.
    await turnAction(page, "record");
    await page.waitForSelector('[data-testid="chain-status"]');
    const record = await panes(page);
    found["5-record-1024"] = record;
    expect([record.drawer !== null, record.story!.right <= record.drawer!.left, record.composer!.right <= record.drawer!.left],
      "the run record beside the story, clear of its composer").toEqual([true, true, true]);
    expect(await page.locator('[data-testid="sheet-close"]').count(), "one close for the run record: its drawer's").toBe(0);
    await within(page, "record-1024");
    await bothThemes(page, "5-record-sheet");
    await page.locator('[data-testid="audit-drawer"] [data-testid="drawer-close"]').click();
    await expect.poll(async () => (await panes(page)).map).toBeNull();
    // The conversations list, beside the story (never over it); a pick shows that turn.
    await turnAction(page, "conversations");
    await page.waitForSelector('[data-testid="thread-run"]');
    const list = await panes(page);
    found["5-conversations-1024"] = list;
    expect([list.rail !== null, list.rail!.right <= list.story!.left], "the list beside the story").toEqual([true, true]);
    await within(page, "conversations-1024");
    await bothThemes(page, "5-conversations");
    await page.locator('[data-testid="thread-run"]').first().click();
    await expect.poll(async () => (await panes(page)).rail, { message: "a pick closes the list" }).toBeNull();
    await page.waitForSelector('[data-testid="turn"][data-turn="1"][data-selected="true"]');

    // At 390: each in the story's place, with a way back to it.
    await page.setViewportSize({ ...PHONE });
    await page.waitForSelector('[data-testid="entry-view"][data-wide="false"]');
    await turnAction(page, "timing");
    await page.waitForSelector('[data-testid="timing-view"] [data-testid="trace-span"]');
    const phone = await panes(page);
    found["5-timing-390"] = phone;
    expect([phone.story, phone.map?.left, phone.map?.right], "Timing full-screen at 390").toEqual([null, 0, 390]);
    await within(page, "timing-390");
    await bothThemes(page, "5-timing-full");
    await page.locator('[data-testid="view-story"]').click();
    await expect.poll(async () => { const now = await panes(page); return [now.story !== null, now.map]; }, { message: "Story: the story, Timing closed" })
      .toEqual([true, null]);
    expect(await page.locator('[data-testid="timing-view"]').count(), "Timing closed").toBe(0);
    await turnAction(page, "record");
    await page.waitForSelector('[data-testid="chain-status"]');
    expect((await panes(page)).drawer, "the run record at 390").not.toBeNull();
    await within(page, "record-390");
    await bothThemes(page, "5-record-full");
    await page.locator('[data-testid="audit-drawer"] [data-testid="drawer-close"]').click();
    await expect.poll(async () => (await panes(page)).story !== null, { message: "its close gives the story back" }).toBe(true);
    await turnAction(page, "conversations");
    await page.waitForSelector('[data-testid="thread-run"]');
    const phoneList = await panes(page);
    found["5-conversations-390"] = phoneList;
    expect([phoneList.story, phoneList.rail?.left, phoneList.rail?.right], "the list in the story's place at 390").toEqual([null, 0, 390]);
    await within(page, "conversations-390");
    await bothThemes(page, "5-conversations-full");
    await page.locator('[data-testid="threads-rail"] [data-testid="rail-toggle"]').click();
    await expect.poll(async () => (await panes(page)).story !== null, { message: "the list's way back" }).toBe(true);
    await finish(watched);
  }, 180_000);

  it("8. Timing never breaks a name mid-word: at 390 and in the 480 px sheet at 1024; light and dark", async () => {
    const { watched, page } = await openPage("#/e/router", PHONE);
    await ask(page, "Where is my order A-1001?", 1);
    await page.locator('[data-testid="composer-message"]').blur();
    await turnAction(page, "timing");
    await page.waitForSelector('[data-testid="timing-view"] [data-testid="trace-span"][data-kind="model"]');
    for (const size of [PHONE, TABLET]) {
      await page.setViewportSize({ ...size });
      await page.waitForFunction((want) => window.innerWidth === want, size.width);
      if (size.width === TABLET.width) {
        // At 1024 Timing is the sheet beside the story (item 5): open it there again if the resize closed it.
        if (await page.locator('[data-testid="timing-view"]').count() === 0) await turnAction(page, "timing");
        await page.waitForSelector('[data-testid="entry-view"][data-sheet="true"] [data-testid="timing-view"]');
      }
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.waitForTimeout(200);
        const cut = await cutWords(page);
        const names = await page.locator('[data-testid="timing-view"] .trace-label').evaluateAll((items) => items.map((item) => (item as HTMLElement).innerText));
        found[`8-${size.width}-${theme}`] = { cut, names };
        expect(cut, `names cut mid-word at ${size.width} in ${theme}: ${names.join(" | ")}`).toEqual([]);
        expect(await sideways(page, size.width), `sideways at ${size.width} in ${theme}`).toBeLessThanOrEqual(0);
        await shot(page, `8-timing-${size.width}-${theme}`);
      }
      await page.emulateMedia({ colorScheme: "light" });
    }
    await finish(watched);
  }, 150_000);

  it("9. the gear's Model and Temperature fields, and the conversations' search, have the page's field look in dark and light", async () => {
    const { watched, page } = await openPage("#/e/router");
    await ask(page, "Where is my order A-1001?", 1);
    const card = '[data-testid="studio-node"][data-node-id="route"]';
    await page.locator(card).hover();
    await page.locator(`${card} [data-testid="node-gear-open"]`).click();
    await page.waitForSelector('[data-testid="node-settings"] [data-testid="settings-model"]');
    const look = (selector: string) => page.locator(selector).evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, border: style.borderTopColor, color: style.color };
    });
    for (const theme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(200);
      const box = await look('[data-testid="settings-instructions"]');
      const fields = { model: await look('[data-testid="settings-model"]'), temperature: await look('[data-testid="settings-temperature"]') };
      found[`9-settings-${theme}`] = { box, ...fields };
      expect(fields, `the gear's fields look like its Instructions box in ${theme}`).toEqual({ model: box, temperature: box });
      await shot(page, `9-settings-${theme}`);
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.locator('[data-testid="node-settings-back"]').click();
    await turnAction(page, "conversations");
    await page.waitForSelector('[data-testid="thread-search"]');
    for (const theme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(200);
      const search = await look('[data-testid="thread-search"]');
      const field = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="threads-rail"]')!).backgroundColor);
      found[`9-search-${theme}`] = { search, rail: field };
      expect(search.background, `the conversations' search has the page's field fill in ${theme}`).toBe(field);
      await shot(page, `9-search-${theme}`);
    }
    await page.emulateMedia({ colorScheme: "light" });
    await finish(watched);
  }, 120_000);
});

describe.each(e2eEngines())("STUDIO-S2-POLISH Timing on the loop sample in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  const { found, dev, openPage, finish, shot } = polishBlock(engine, "s2-polish-loop", loopWorkspace);
  const TIMING_ROWS = '[data-testid="map-pane"] [data-testid="timing-view"] [data-testid="trace-span"][data-kind="tool"]';

  it("8b. a tool call's arguments in Timing break between words only, never inside one: at 390 and 1440; light and dark", async () => {
    const runId = await startRun(dev(), "/studio/v1/runs", { entry: "draft-review",
      input: { brief: "Announce that Acme now opens on Saturdays and Sundays, 10:00 to 16:00, from 1 November" } });
    await waitForRun(dev(), runId, "succeeded", 60_000);
    const { watched, page } = await openPage(`#/e/draft-review?run=${encodeURIComponent(runId)}`, PHONE);
    await showMap(page);
    await page.locator('[data-testid="map-timing-toggle"]').click();
    await page.waitForSelector(TIMING_ROWS);
    for (const size of [PHONE, WIDE]) {
      await page.setViewportSize({ ...size });
      await page.waitForFunction((want) => window.innerWidth === want, size.width);
      await page.waitForSelector(`[data-testid="entry-view"][data-wide="${size.width >= 1280}"]`, { state: "attached" });
      if (await page.locator('[data-testid="map-pane"] [data-testid="timing-view"]').count() === 0) await page.locator('[data-testid="map-timing-toggle"]').click();
      await page.waitForSelector(TIMING_ROWS);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.waitForTimeout(200);
        const cut = await cutWords(page);
        const tools = await page.locator(`${TIMING_ROWS} .trace-label`).evaluateAll((items) => items.map((item) => (item as HTMLElement).innerText));
        found[`8b-${size.width}-${theme}`] = { cut, tools };
        expect(cut, `words cut at ${size.width} in ${theme}: ${tools.join(" | ")}`).toEqual([]);
        expect(await sideways(page, size.width), `sideways at ${size.width} in ${theme}`).toBeLessThanOrEqual(0);
        await shot(page, `8b-timing-loop-${size.width}-${theme}`);
      }
      await page.emulateMedia({ colorScheme: "light" });
    }
    await finish(watched);
  }, 180_000);
});
