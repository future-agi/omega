// The workspace by keys and clicks alone, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against
// the BUILT `omega dev` with a temp HOME/XDG (harness.ts). Scripted: the fixture's keyless function models.
//
//   State and Diff   a step's ⋯ opens the whole state after it, its two buttons, [ ] and d move through the run, Esc brings
//                    the step back with the focus; at 1440, 1279, 1100 and 390, and after a reload
//   the map          m gives it the focus, + - 0 zoom, Tab reaches a node and Enter opens it as a click does
//   Help             the keys it lists for a finished run each do what it says; Chat, a task tree and a society list only
//                    theirs; no key acts on the page behind it

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
  type EngineName,
  type WatchedContext,
} from "./harness.js";

describe.each(e2eEngines())(
  "keys, Help and the whole state in %s (built omega dev; function models, deterministic)",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let place: string;

    beforeAll(async () => {
      ws = await workspace(`keys-state-${engine}`);
      dev = await startDev(ws.project, ws.env);
      browser = await launchEngine(engine, ws.env);
      const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "router" });
      const run = await dev.api<{ id: string }>(`/studio/v1/threads/${thread.id}/runs`, {
        input: { question: "Where is order 42?" },
      });
      const status = async () =>
        (await dev.api<{ status: string }>(`/studio/v1/runs/${encodeURIComponent(run.id)}`)).status;
      for (let tries = 0; (await status()) !== "succeeded"; tries += 1) {
        if (tries >= 100) throw new Error(`the run did not succeed: ${await status()}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      place = `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`;
    }, 120_000);

    afterAll(async () => {
      killAllDevServers();
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    async function open(
      width: number,
      hash = place,
    ): Promise<{ watched: WatchedContext; page: Page }> {
      const watched = await watchedContext(browser, {
        viewport: { width, height: width < 600 ? 844 : 900 },
      });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
      await page.evaluate((target) => {
        window.location.hash = target;
      }, hash);
      await page.waitForSelector(`${S.runStatus}, ${S.turnMenu}`, { state: "attached" });
      // The page gives the message box, or the step's title, the focus once it is drawn.
      await page.waitForFunction(() => document.activeElement !== document.body);
      return { watched, page };
    }
    async function finish(watched: WatchedContext): Promise<void> {
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    }
    /** A step's ⋯ by keyboard. A step that has only just come draws its head again, and the menu closes: open it until it stays. */
    async function openStepMenu(page: Page): Promise<void> {
      const item = page.getByTestId("step-view-state");
      for (let attempt = 0; attempt < 5 && !(await item.isVisible()); attempt += 1) {
        await page.locator(S.stepMenu).focus();
        await page.keyboard.press("Enter");
        await item.waitFor({ state: "visible", timeout: 1_500 }).catch(() => undefined);
      }
    }
    const leaveFields = (page: Page) =>
      page.evaluate(() => {
        (document.activeElement as HTMLElement | null)?.blur();
      });
    const headline = (page: Page, step: number) =>
      page.waitForFunction(
        (at) =>
          new RegExp(`^After step ${at}( |$)`).test(
            document.querySelector('[data-testid="step-headline"]')?.textContent?.trim() ?? "",
          ),
        step,
      );
    const focusIn = (page: Page, selector: string) =>
      page.waitForFunction(
        (at) => document.querySelector(at)?.contains(document.activeElement) === true,
        selector,
      );
    /** Whether the list of chats is open; closed, some views draw nothing of it. */
    const chats = async (page: Page) =>
      (await page.locator('[data-testid="threads-rail"][data-open="true"]').count()) > 0;
    const zoom = (page: Page) =>
      page.evaluate(() =>
        Number(
          /scale\(([\d.]+)\)/.exec(
            document.querySelector<HTMLElement>(".react-flow__viewport")!.style.transform,
          )![1],
        ),
      );

    it.each([1440, 1279, 1100, 390])(
      "shows the whole state after a step from its ⋯, goes from step to step, and comes back (%i px)",
      async (width) => {
        const { watched, page } = await open(width, `${place}&node=route`);
        await page.waitForSelector(S.stepView);
        await openStepMenu(page);
        await page.getByTestId("step-view-state").click();
        await page.waitForSelector(`${S.stepPanel} ${S.stepTab("state")}[aria-selected="true"]`);
        await headline(page, 2);
        await focusIn(page, S.stepPanel);
        expect(
          await page.locator('[data-testid="state-value"] [data-path="/nodes/route"]').count(),
        ).toBe(1);

        await page.getByTestId("step-next").click();
        await headline(page, 3);
        // On a phone the panel is a dialog, and the workspace's keys are off behind it.
        for (let back = 0; back < 2; back += 1)
          await (width === 390
            ? page.getByTestId("step-previous").click()
            : page.keyboard.press("["));
        await headline(page, 1);
        // At the first step there is no step before: the button goes away, and the other one has its focus.
        expect(await page.getByTestId("step-previous").count()).toBe(0);
        await page.getByTestId("step-next").click();
        await headline(page, 2);
        await page.getByTestId("step-previous").focus();
        await page.keyboard.press("Enter");
        await headline(page, 1);
        await focusIn(page, '[data-testid="step-next"]');
        await page.keyboard.press("Enter");
        await headline(page, 2);
        await page.keyboard.press("d");
        await page.waitForSelector(`${S.stepPanel} ${S.stepTab("diff")}[aria-selected="true"]`);
        if (width === 390)
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(390);

        // The address holds it, on a phone too.
        await page.reload();
        await page.waitForSelector(`${S.stepPanel} ${S.stepTab("diff")}[aria-selected="true"]`);
        await finish(watched);
      },
      60_000,
    );

    it.each([1440, 1279, 1100, 390])(
      "Esc in State and Diff brings the step back, with the focus (%i px)",
      async (width) => {
        const { watched, page } = await open(width, `${place}&node=route`);
        await page.waitForSelector(S.stepView);
        await openStepMenu(page);
        await page.getByTestId("step-view-state").focus();
        await page.keyboard.press("Enter");
        await focusIn(page, S.stepPanel);
        await page.keyboard.press("Escape");
        await page.waitForSelector(`${S.stepView}[data-node-id="route"]`);
        await page.waitForSelector(S.stepPanel, { state: "detached" });
        await focusIn(page, '[data-testid="step-view-title"]');
        await finish(watched);
      },
      60_000,
    );

    it("reaches the map with m, zooms it, and opens the node that has the focus with Enter", async () => {
      const { watched, page } = await open(1440);
      await page.waitForSelector(S.flowNode);
      await leaveFields(page);
      await page.keyboard.press("m");
      await focusIn(page, S.canvas);
      await page.keyboard.press("0");
      await page.waitForTimeout(400);
      const before = await zoom(page);
      await page.keyboard.press("-");
      await expect.poll(() => zoom(page)).toBeLessThan(before);
      // WebKit's Tab skips what is not a field unless the person asks for more: the node is given the focus there.
      if (engine === "webkit") await page.locator(`${S.flowNode}[data-id="input"]`).focus();
      else
        for (
          let press = 0;
          press < 12 &&
          (await page.evaluate(() => !document.activeElement!.matches(".react-flow__node")));
          press += 1
        )
          await page.keyboard.press("Tab");
      const node = await page.evaluate(() => document.activeElement!.getAttribute("data-id"));
      expect(node).not.toBeNull();
      await page.keyboard.press("Enter");
      await page.waitForSelector(`${S.stepView}[data-node-id="${node}"]`);
      await finish(watched);
    }, 60_000);

    it("lists keys in Help that do what it says", async () => {
      const { watched, page } = await open(1440);
      await leaveFields(page);
      await page.keyboard.press("?");
      await page.getByTestId("help-entry-shortcuts").waitFor();
      const listed = await page
        .locator('[data-testid="help-entry-shortcuts"] kbd')
        .allTextContents();
      expect(listed).toEqual(
        expect.arrayContaining([
          "w",
          "d",
          "/",
          "g",
          "Shift+T",
          "+, - and 0",
          "p",
          "b and Shift+B",
          "a and r",
        ]),
      );
      await page.keyboard.press("Escape");
      await page.getByTestId("help-sheet").waitFor({ state: "detached" });

      await page.keyboard.press("w");
      await page.waitForSelector(`${S.stepView}[data-node-id="route"]`);
      await leaveFields(page);
      await page.keyboard.press("Shift+T");
      await page.waitForSelector('[data-testid="map-timing-toggle"][aria-checked="true"]');
      await page.keyboard.press("Shift+T");
      await page.waitForSelector('[data-testid="map-view-map"][aria-checked="true"]');
      await page.keyboard.press("j");
      await page.waitForSelector(`${S.stepView}:not([data-node-id="route"])`);
      await page.keyboard.press("k");
      await page.waitForSelector(`${S.stepView}[data-node-id="route"]`);
      await page.keyboard.press("b");
      await page.waitForSelector('[data-testid="canvas"] :text("before")');
      await page.keyboard.press("b");
      // The key is there once the step's calls are read, as the button is.
      await page.getByTestId("step-view-try-call").waitFor();
      await page.keyboard.press("p");
      await page.getByTestId("try-call-title").waitFor();
      await page.keyboard.press("Escape");
      await page.waitForSelector(S.stepView);
      await leaveFields(page);
      await page.keyboard.press("Escape");
      await page.waitForSelector(S.stepView, { state: "detached" });
      await page.keyboard.press("d");
      await page.getByText("Showing every step").waitFor();
      await leaveFields(page);
      await page.keyboard.press("/");
      await focusIn(page, ".composer");
      await finish(watched);
    }, 60_000);

    it("no key acts on the page behind Help, wherever the focus is", async () => {
      const { watched, page } = await open(1440, `${place}&node=route`);
      await page.waitForSelector(S.stepView);
      await page.getByTestId("step-view-try-call").waitFor();
      await leaveFields(page);
      const marks = page.locator('[data-testid="canvas"] :text("before")');
      const state = async () => ({
        hash: await page.evaluate(() => window.location.hash),
        step: await page.locator(S.stepView).getAttribute("data-node-id"),
        marks: await marks.count(),
        after: await page.locator('[data-testid="canvas"] :text("after")').count(),
        trying: await page.getByTestId("try-call-title").count(),
        chats: await chats(page),
      });
      const before = await state();
      await page.keyboard.press("?");
      const help = page.getByTestId("help-sheet");
      await help.waitFor();
      for (const place of ["in Help", "on the page"]) {
        // A click on Help's own text takes the focus off its button.
        if (place === "on the page") {
          await help.locator("h3").first().click();
          await leaveFields(page);
        }
        for (const key of [
          "b",
          "Shift+B",
          "p",
          "d",
          "w",
          "/",
          "g",
          "m",
          "f",
          "j",
          "]",
          "Shift+T",
          "\\",
          "Alt+s",
        ])
          await page.keyboard.press(key);
        await page.waitForTimeout(300);
        expect(await state(), `focus ${place}`).toEqual(before);
        expect(await help.count()).toBe(1);
      }
      await page.keyboard.press("Escape");
      await help.waitFor({ state: "detached" });
      // And without Help the key is there again.
      await leaveFields(page);
      await page.keyboard.press("b");
      await expect.poll(() => marks.count()).toBeGreaterThan(before.marks);
      await finish(watched);
    }, 60_000);

    it("Esc and Mod+Enter behind Help do nothing to a call that is tried", async () => {
      const { watched, page } = await open(1440, `${place}&node=route`);
      const calls: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && /\/calls\//.test(request.url()))
          calls.push(request.url());
      });
      await page.getByTestId("step-view-try-call").click();
      const title = page.getByTestId("try-call-title");
      await title.waitFor();
      const help = page.getByTestId("help-sheet");
      await page.getByTestId("header-help").click();
      await help.waitFor();
      await page.keyboard.press("Escape");
      await help.waitFor({ state: "detached" });
      await page.waitForTimeout(300);
      expect(await title.count()).toBe(1);
      // Firefox presses the focused Close button on Control+Enter, so this comes last.
      await page.getByTestId("header-help").click();
      await help.waitFor();
      await page.keyboard.press("Control+Enter");
      await page.waitForTimeout(300);
      expect(await title.count()).toBe(1);
      expect(calls).toEqual([]);
      await finish(watched);
    }, 60_000);

    it.each([
      [
        "support",
        '[data-testid="chat-view"]',
        "These work in Chat.",
        ["w", "/", "p", "[ and ]"],
        "g",
      ],
      [
        "tree",
        '[data-entry-kind="tree"]',
        "These work on this page.",
        ["w", "/", "p", "g"],
        "[ and ]",
      ],
      [
        "society",
        '[data-entry-kind="society"]',
        "These work on this page.",
        ["w", "/", "p", "g"],
        "[ and ]",
      ],
    ] as const)(
      "Help over %s lists only the keys that work there",
      async (entry, view, note, absent, there) => {
        const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
        const page = await watched.context.newPage();
        page.setDefaultTimeout(10_000);
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
        await page.evaluate((id) => {
          window.location.hash = `#/e/${id}`;
        }, entry);
        await page.waitForSelector(view);
        await page.waitForTimeout(400);
        await leaveFields(page);
        await page.keyboard.press("?");
        const list = page.locator('[role="dialog"] dl.shortcuts').last();
        await list.waitFor();
        const listed = await list.locator("kbd").allTextContents();
        expect(listed).toContain(there);
        expect(listed).toContain("\\");
        for (const key of absent) expect(listed).not.toContain(key);
        await page.keyboard.press("Escape");
        await list.waitFor({ state: "detached" });
        // The header's Help says the same, and that there is more.
        await page.getByTestId("header-help").click();
        const whole = page.getByTestId("help-entry-shortcuts");
        await whole.waitFor();
        expect(await whole.locator("kbd").allTextContents()).toEqual(listed);
        expect(await page.getByTestId("help-view-note").innerText()).toContain(note);
        await page.keyboard.press("Escape");
        await whole.waitFor({ state: "detached" });
        await leaveFields(page);
        // One of them, pressed.
        const open = await chats(page);
        await page.keyboard.press("\\");
        await expect.poll(() => chats(page)).toBe(!open);
        await finish(watched);
      },
      60_000,
    );
  },
);
