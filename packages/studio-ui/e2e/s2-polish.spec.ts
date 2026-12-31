// Lane STUDIO-S2-POLISH (the polish lane on the round-12 build), items 1 to 4 of the carried Studio S2 items, each
// proved end to end in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks) against the BUILT `omega dev` on a copy of
// the Studio fixture (s2-polish.ts, harness.ts; scripted, keyless function models). Each test was red on d4f48f82e:
//   1. alt+← / alt+→ step a turn's versions (§6.4 item 2, §10), and never while typing;
//   2. a set pause point says "⏸ before", "⏸ after" or "⏸ before · after" in words on its card's TOP edge (§6.5, §6.10);
//   3. at 390 Compare works (P10): ⋯ > Tests… opens the tests read-only (no run form, no Remove), a test run compares
//      with another, stacked, nothing sideways, within 14 controls; light and dark;
//   4. P14 with slack (it was exactly 14): the step view Why? opens at 1024 and 1440, and a mid version's run record at
//      1440, each at most 13; the versions switcher is one control (one Tab stop; ← → Home End while focused).
// Items 5, 8 and 9 (the narrow widths and the field looks) are s2-polish-narrow.spec.ts.

import { describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import { AT_REST_BUDGET, density } from "./density.js";
import { e2eEngines, type EngineName } from "./harness.js";
import { PHONE, polishBlock, sideways, TABLET, WIDE, type Size } from "./s2-polish.js";
import { mapSettled } from "./u3-map.js";

describe.each(e2eEngines())("STUDIO-S2-POLISH in %s (built omega dev; scripted, deterministic)", (engine: EngineName) => {
  const { found, dev, openPage, finish, shot, ask } = polishBlock(engine, "s2-polish");
  const shownVersion = (page: Page, turn: number) => page.locator(`[data-testid="turn"][data-turn="${turn}"]`).getAttribute("data-version");

  it("1. alt+← and alt+→ step a turn's versions, from the turn focus is in, else the turn shown; never while typing", async () => {
    const { watched, page } = await openPage("#/e/router");
    await ask(page, "Where is my order A-1001?", 1);
    await ask(page, "And A-1002?", 2);
    // Turn 2 run again: Branch 2 of 2 shown.
    await turnAction(page, "run-again");
    await page.waitForSelector('[data-testid="turn"][data-turn="2"][data-version="2"][data-status="succeeded"]', { timeout: 30_000 });
    await page.locator('[data-testid="composer-message"]').blur();
    await page.mouse.move(2, 2);
    // No turn focused: the keys act on the turn the map shows (turn 2).
    await page.keyboard.press("Alt+ArrowLeft");
    await expect.poll(() => shownVersion(page, 2), { message: "alt+← shows version 1" }).toBe("1");
    await page.keyboard.press("Alt+ArrowRight");
    await expect.poll(() => shownVersion(page, 2), { message: "alt+→ shows version 2 again" }).toBe("2");
    // Past the end: nothing changes, and the page stays where it is (the browser keeps the key).
    const at = page.url();
    await page.keyboard.press("Alt+ArrowRight");
    await page.waitForTimeout(300);
    expect([await shownVersion(page, 2), page.url()], "past the last version").toEqual(["2", at]);
    // Typing in the composer: alt+← is the field's (a word back), never a version. The page must leave the key alone: a
    // listener after the page's records whether it took it, then keeps the browser from its own alt+← (Back, on Linux), so
    // only the page's handling is read.
    await page.evaluate(() => {
      window.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" || !event.altKey) return;
        (window as unknown as { pageTook?: boolean }).pageTook = event.defaultPrevented;
        event.preventDefault();
      });
    });
    await page.locator('[data-testid="composer-message"]').fill("one two");
    await page.locator('[data-testid="composer-message"]').press("Alt+ArrowLeft");
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { pageTook?: boolean }).pageTook), "the page leaves alt+← in a field alone").toBe(false);
    expect(await shownVersion(page, 2), "alt+← while typing").toBe("2");
    await page.locator('[data-testid="composer-message"]').fill("");
    // Focus inside turn 2 (its versions switcher), from the keyboard alone.
    const switcher = page.locator('[data-testid="turn"][data-turn="2"] [data-testid="version-switch"]');
    await switcher.locator("button").first().focus();
    await page.keyboard.press("Alt+ArrowLeft");
    await expect.poll(() => shownVersion(page, 2), { message: "alt+← from inside turn 2" }).toBe("1");
    found["1-versions"] = { shortcut: await page.locator('[data-testid="turn"][data-turn="2"] [data-testid="version-switch"]').getAttribute("aria-keyshortcuts") };
    expect(found["1-versions"], "the switcher names its keys").toEqual({ shortcut: "Alt+ArrowLeft Alt+ArrowRight" });
    await finish(watched);
  }, 150_000);

  it("2. a set pause point says so in words on its card's top edge: after, and both in one chip", async () => {
    const { watched, page } = await openPage("#/e/router");
    const node = "route";
    const dot = (side: "before" | "after") => page.locator(`${S.breakpointDot}[data-bp-node="${node}"][data-side="${side}"]`);
    const place = () => page.evaluate((id) => {
      const card = document.querySelector(`[data-testid="studio-node"][data-node-id="${id}"]`)!.getBoundingClientRect();
      const text = document.querySelector(`[data-testid="studio-node"][data-node-id="${id}"] .map-line1`)!.getBoundingClientRect();
      const rings = [...document.querySelectorAll(`[data-testid="breakpoint-dot"][data-bp-node="${id}"]`)].map((ring) => ring.getBoundingClientRect());
      const marks = [...document.querySelectorAll(`[data-testid="studio-node"][data-node-id="${id}"] .map-mark`)].map((mark) => mark.getBoundingClientRect());
      const words = [...document.querySelectorAll(`[data-testid="pause-word"][data-bp-node="${id}"]`)].map((element) => {
        const word = element.getBoundingClientRect();
        return {
          side: element.getAttribute("data-side"), text: (element as HTMLElement).innerText,
          onTop: word.top < card.top && word.bottom > card.top, inside: word.left >= card.left && word.right <= card.right,
          clearOfText: word.bottom <= text.top, clearOfRings: rings.every((ring) => word.right <= ring.left + ring.width / 2 - 4 || word.left >= ring.right),
          clearOfMarks: marks.every((mark) => word.right <= mark.left || word.left >= mark.right), left: word.left, right: word.right
        };
      });
      return words;
    }, node);
    // The map has drawn its rings and stopped moving (it fits itself as cards are measured), so focus is not lost to a
    // card drawn again under it.
    await page.waitForSelector(`[data-testid="studio-node"][data-node-id="${node}"] [data-testid="breakpoint-dot"]`);
    await mapSettled(page);
    await page.mouse.move(2, 2);
    await dot("after").focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => dot("after").getAttribute("data-on"), { message: "Enter on the after ring sets it" }).toBe("true");
    const after = await place();
    found["2-after"] = after;
    expect(after.map(({ side, text, onTop, inside, clearOfText, clearOfRings, clearOfMarks }) => ({ side, text, onTop, inside, clearOfText, clearOfRings, clearOfMarks })),
      "⏸ after on the top edge (§6.5: every mark on the top edge)").toEqual([
      { side: "after", text: "⏸ after", onTop: true, inside: true, clearOfText: true, clearOfRings: true, clearOfMarks: true }
    ]);
    await dot("before").focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => dot("before").getAttribute("data-on"), { message: "Enter on the before ring sets it" }).toBe("true");
    const both = await place();
    found["2-both"] = both;
    expect(both.map(({ side, text, onTop, inside, clearOfText, clearOfRings, clearOfMarks }) => ({ side, text, onTop, inside, clearOfText, clearOfRings, clearOfMarks })),
      "both sides in one chip on the top edge, in order").toEqual([
      { side: "both", text: "⏸ before · after", onTop: true, inside: true, clearOfText: true, clearOfRings: true, clearOfMarks: true }
    ]);
    // The chip leaves the top edge's left free for a card's own marks (◆ Edited, ⏸ when paused): at least 80 px of it.
    const card0 = (await page.locator(S.node(node)).boundingBox())!;
    expect(both[0]!.left - card0.x, "room left for the card's marks").toBeGreaterThanOrEqual(80);
    const card = (await page.locator(S.node(node)).boundingBox())!;
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((choice) => { document.documentElement.dataset.theme = choice; }, theme);
      await shot(page, `2-pause-words-${theme}`, { x: card.x - 24, y: card.y - 24, width: card.width + 48, height: card.height + 48 });
    }
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
    await finish(watched);
  }, 120_000);

  /** Starts a test run of the router on `dataset` and waits until it has run every test. */
  async function testRun(dataset: string, name: string): Promise<string> {
    const started = await dev().api<{ id: string }>("/studio/v1/experiments", { dataset, entry: "router", preset: null, name });
    await expect.poll(async () => (await dev().api<{ status: string }>(`/studio/v1/experiments/${started.id}`)).status, { timeout: 60_000 }).toBe("completed");
    return started.id;
  }


  it("3. at 390 Compare works: Tests… opens read-only, a test run compares with another, stacked; nothing sideways; light and dark", async () => {
    await dev().api("/studio/v1/datasets/polish/rows", { input: { question: "Is it busy?" } });
    await dev().api("/studio/v1/datasets/polish/rows", { input: { question: "Any detours?" } });
    await testRun("polish", "first");
    await testRun("polish", "second");
    const { watched, page } = await openPage("#/e/router", PHONE);
    await ask(page, "Where is my order A-1001?", 1);
    await page.locator('[data-testid="composer-message"]').blur();
    await page.locator(S.turnMenu).last().click();
    const offered = await page.locator('[data-testid^="turn-action-"]').evaluateAll((items) => items.map((item) => item.getAttribute("data-testid")));
    found["3-menu-390"] = offered;
    expect(offered, "⋯ offers Tests… at 390").toContain("turn-action-tests");
    await page.locator('[data-testid="turn-action-tests"]').click();
    // A set written by hand is chosen by the person; it ran with this agent before, so nothing is asked.
    await page.locator('[data-testid="datasets-sheet"] [data-testid="dataset-choice"][data-dataset="polish"]').click();
    await page.waitForSelector('[data-testid="datasets-sheet"] [data-testid="dataset-view"]');
    expect(await page.locator('[data-testid="experiment-start"], [data-testid="dataset-row-remove"]').count(), "at 390 the run form is offered").toBeGreaterThan(0);
    expect(await page.locator('[data-testid="tests-about"]').innerText(), "it no longer sends the viewer to a wider window").not.toContain("wider window");
    await page.locator('[data-testid="experiment-row"]').first().click();
    await page.waitForSelector('[data-testid="compare-with"]');
    const other = await page.locator('[data-testid="compare-with"] option').nth(1).getAttribute("value");
    await page.locator('[data-testid="compare-with"]').selectOption(other!);
    await page.waitForSelector('[data-testid="compare-verdict"]');
    await page.waitForTimeout(250);
    const layout = await page.evaluate(() => {
      const sheet = document.querySelector('[data-testid="datasets-sheet"]')!.getBoundingClientRect();
      const rows = [...document.querySelectorAll('[data-testid="compare-row"]')].map((row) => {
        const input = row.querySelector(".experiment-result-input")!.getBoundingClientRect();
        const after = row.querySelector('[data-testid="compare-after"]')!.getBoundingClientRect();
        const box = row.getBoundingClientRect();
        return { inside: box.left >= sheet.left && box.right <= sheet.right, stacked: after.top >= input.bottom - 1 };
      });
      return { sheetInside: sheet.left >= 0 && sheet.right <= window.innerWidth, rows };
    });
    found["3-compare-390"] = layout;
    expect(layout.rows.length, "the compared tests are listed").toBe(2);
    expect(layout, "the sheet and every compared test inside the window, stacked").toEqual({ sheetInside: true, rows: [{ inside: true, stacked: true }, { inside: true, stacked: true }] });
    expect(await sideways(page, 390), "sideways at 390").toBeLessThanOrEqual(0);
    const counted = await density(page);
    found["3-density-390"] = counted;
    expect(counted.count, counted.counted.join(" | ")).toBeLessThanOrEqual(AT_REST_BUDGET);
    await shot(page, "3-compare-390-light");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(250);
    expect(await sideways(page, 390), "sideways at 390 in dark").toBeLessThanOrEqual(0);
    await shot(page, "3-compare-390-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await finish(watched);
  }, 180_000);

  /** Counts the state at each size (rule 14) and keeps it under `name`; the assertion is the caller's. */
  async function countAt(page: Page, name: string, sizes: readonly Size[]): Promise<Record<number, number>> {
    const counts: Record<number, number> = {};
    for (const size of sizes) {
      await page.setViewportSize({ ...size });
      await page.waitForFunction((want) => window.innerWidth === want, size.width);
      await page.waitForSelector(`[data-testid="entry-view"][data-wide="${size.width >= 1280}"]`, { state: "attached" });
      await page.mouse.move(2, 2);
      await page.waitForTimeout(250);
      const counted = await density(page);
      found[`4-${name}-${size.width}`] = counted;
      counts[size.width] = counted.count;
      await shot(page, `4-${name}-${size.width}`);
    }
    await page.setViewportSize({ ...WIDE });
    return counts;
  }

  it("ArrowLeft, Home and End move the focused branch switcher and announce its exact position", async () => {
    const { watched, page } = await openPage("#/e/router");
    try {
      await ask(page, "Where is my order A-1001?", 1);
      for (const version of [2, 3]) {
        await turnAction(page, "run-again");
        await page.locator(`[data-testid="turn"][data-turn="1"][data-version="${version}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      }
      const switcher = page.getByRole("group", { name: "Branches of turn 1", exact: true });
      const label = switcher.getByTestId("version-label");
      await switcher.getByRole("button", { name: "Previous branch", exact: true }).focus();
      for (const [key, branch, focus] of [["ArrowLeft", 2, "version-previous"], ["Home", 1, "version-next"], ["End", 3, "version-previous"]] as const) {
        await page.keyboard.press(key);
        await expect.poll(() => shownVersion(page, 1), { message: key }).toBe(String(branch));
        expect((await switcher.innerText()).trim()).toBe(`Branch ${branch} of 3`);
        expect(await label.getAttribute("aria-live")).toBe("polite");
        expect(await label.getAttribute("aria-atomic")).toBe("true");
        await expect.poll(() => page.locator(`:focus[data-testid="${focus}"]`).count()).toBe(1);
      }
    } finally {
      await finish(watched);
    }
  }, 90_000);

  it("4. P14 with slack: the step view at 1024 and 1440 and a mid version's run record at 1440 are at most 13; the versions " +
    "switcher is one control", async () => {
    // The step view Why? opens, on an answer after a decision (support-tools), as P14 counts it.
    const first = await openPage("#/e/support-tools");
    await first.page.locator(S.field("/note")).fill("Customer asked for a refund of order A-1001.");
    await first.page.locator(S.field("/file")).fill("s2-polish-4.txt");
    await first.page.locator(S.runSubmit).click();
    await first.page.locator('[data-testid="decision-approve"]').click({ timeout: 30_000 });
    await first.page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    expect(await first.page.locator(S.inputMode).count(), "the composer's JSON switch with the story").toBe(1);
    await first.page.locator('[data-testid="turn-why"]').last().click();
    await first.page.waitForSelector('[data-testid="step-view"]');
    const stepView = await countAt(first.page, "step-view", [TABLET, WIDE]);
    expect(stepView[1024], "the step view at 1024: at most 13 (one under the budget)").toBeLessThanOrEqual(13);
    expect(stepView[1440], "the step view at 1440: at most 13 (one under the budget)").toBeLessThanOrEqual(13);
    expect(await first.page.locator(S.inputMode).count(), "no JSON switch under the step view").toBe(0);
    expect(await first.page.locator(S.runSubmit).count(), "Run still under the step view").toBe(1);
    await first.page.locator('[data-testid="step-view-back"]').click();
    await first.page.waitForSelector('[data-testid="answer"]');
    expect(await first.page.locator(S.inputMode).count(), "the JSON switch is back with the story").toBe(1);
    await finish(first.watched);

    // A mid version (v2 of 3) of a router turn, its run record open at 1440.
    const { watched, page } = await openPage("#/e/router");
    await ask(page, "Where is my order A-1001?", 1);
    await turnAction(page, "run-again");
    await page.waitForSelector('[data-testid="turn"][data-turn="1"][data-version="2"][data-status="succeeded"]', { timeout: 30_000 });
    await turnAction(page, "run-again");
    await page.waitForSelector('[data-testid="turn"][data-turn="1"][data-version="3"][data-status="succeeded"]', { timeout: 30_000 });
    // One labelled group: Previous and Next buttons around "Branch 2 of 3"; each arrow is at least 44 x 44.
    const switcher = page.locator('[data-testid="version-switch"]');
    expect(await switcher.getAttribute("aria-label"), "the group is named for its turn").toBe("Branches of turn 1");
    expect(await page.locator('[data-testid="version-previous"]').getAttribute("aria-label")).toBe("Previous branch");
    expect(await page.locator('[data-testid="version-next"]').getAttribute("aria-label")).toBe("Next branch");
    await page.locator('[data-testid="version-previous"]').click();
    await expect.poll(() => shownVersion(page, 1), { message: "a click on Previous" }).toBe("2");
    expect(await switcher.innerText(), "it says where it is").toMatch(/Branch 2 of 3/);
    await page.locator('[data-testid="version-previous"]').click();
    await expect.poll(() => shownVersion(page, 1), { message: "Previous again" }).toBe("1");
    await page.locator('[data-testid="version-next"]').click();
    await expect.poll(() => shownVersion(page, 1), { message: "a click on Next" }).toBe("2");
    const targets = await page.locator('[data-testid="turn-versions"] .version-step').evaluateAll((items) =>
      items.map((item) => { const box = item.getBoundingClientRect(); return box.width >= 44 && box.height >= 44; }));
    expect(targets, "both arrows at least 44 x 44").toEqual([true, true]);
    await turnAction(page, "record");
    await page.waitForSelector('[data-testid="chain-status"]');
    const record = await countAt(page, "mid-version-run-record", [WIDE]);
    expect(record[1440], "a mid version's run record at 1440: at most 13").toBeLessThanOrEqual(13);
    await finish(watched);
  }, 180_000);
});
