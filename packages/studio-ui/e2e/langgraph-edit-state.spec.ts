// "Edit state" of a LangGraph graph in Python, end to end against the BUILT `omega dev`: from a finished run, at a pause point and
// from the history, the graph's own state is shown, a changed value goes on, a list that the graph adds to is not doubled, and a
// refused edit keeps what was typed. No outside model. It needs a Python environment with langgraph and
// langgraph-checkpoint-sqlite: LANGGRAPH_STATELESS_VENV, in versions whose state Omega can change (it offers nothing for others).
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S, startRun, turnAction } from "../src/testing/page-objects.js";
import {
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const VENV = process.env.LANGGRAPH_STATELESS_VENV ?? "";
const CLAIMS = `import operator
from typing import Annotated, TypedDict
from langgraph.graph import END, START, StateGraph


class State(TypedDict, total=False):
    claim: str
    payout: int
    notes: Annotated[list[str], operator.add]
    letter: str


def review(state):
    return {"notes": ["seen"], "payout": 4700}


def write(state):
    return {"letter": f"{state['claim']} gets {state['payout']} ({', '.join(state['notes'])})"}


builder = StateGraph(State)
builder.add_node("review", review)
builder.add_node("write", write)
builder.add_edge(START, "review")
builder.add_edge("review", "write")
builder.add_edge("write", END)
claims = builder.compile()
`;

describe.skipIf(VENV === "").each(e2eEngines())(
  "Edit state of a graph in %s (built omega dev)",
  (engine) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let takesState = false;
    beforeAll(async () => {
      ws = await workspace(`graph-state-${engine}`);
      const project = path.join(ws.dir, "claims");
      mkdirSync(project);
      writeFileSync(path.join(project, "claims.py"), CLAIMS);
      writeFileSync(
        path.join(project, "langgraph.json"),
        JSON.stringify({ dependencies: ["."], graphs: { claims: "./claims.py:claims" } }),
      );
      symlinkSync(VENV, path.join(project, ".venv"));
      dev = await startDev(project, ws.env);
      takesState = Object.hasOwn(
        await dev.api<object>("/studio/v1/entries/claims"),
        "bridgeStateEditContinue",
      );
      browser = await launchEngine(engine, ws.env);
    }, 120_000);
    afterAll(async () => {
      killAllDevServers();
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    const open = async (width = 1440): Promise<Page> => {
      const { context } = await watchedContext(browser, { viewport: { width, height: 900 } });
      const page = await context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate(() => {
        window.location.hash = "#/e/claims";
      });
      return page;
    };
    const ended = (page: Page) =>
      page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    const payout = (form: Locator) => form.locator('[data-testid="state-field-payout"]');
    /** Forks from the shown form with 5,000: the new branch goes on by itself. */
    const goOn = async (page: Page, form: Locator) => {
      expect(await payout(form).inputValue()).toBe("4700");
      expect(await form.locator('[data-testid="edit-state-node"]').inputValue()).toBe("review");
      await payout(form).fill("5000");
      await form.locator('[data-testid="edit-state-save"]').click();
      await page.locator('[data-testid="edit-state-open-run"]').click();
      await expect
        .poll(() => page.locator('[data-testid="turn"]').last().textContent(), { timeout: 30_000 })
        .toContain("C-307 gets 5000 (seen)");
    };

    it("goes on with a changed value from a finished run, and keeps what was typed over a refusal", async ({
      skip,
    }) => {
      if (!takesState) skip();
      const page = await open();
      try {
        await startRun(page, { claim: "C-307" });
        await ended(page);
        await turnAction(page, "edit-state");
        const form = page.getByRole("dialog", { name: "Edit state", exact: true });
        await form.locator('[data-testid="edit-state-as-json"]').click();
        await form.locator(".cm-content").click();
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.insertText('{"payuot": 5000}');
        await form.locator('[data-testid="edit-state-save"]').click();
        await expect
          .poll(() => form.locator('[role="alert"]').allTextContents(), { timeout: 20_000 })
          .toEqual(["This graph's state has no payuot. It has claim, payout, notes, letter."]);
        // The server refuses too: the reason is said, and what was typed is still there.
        await page.route("**/fork", (route) =>
          route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "invalid_run", message: "Not now" } }),
          }),
        );
        await form.locator(".cm-content").click();
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.insertText('{"payout": 5100}');
        await form.locator('[data-testid="edit-state-save"]').click();
        await expect
          .poll(() => form.locator('[role="alert"]').allTextContents(), { timeout: 20_000 })
          .toEqual(["Could not fork from here: Not now"]);
        await page.unroute("**/fork");
        await page.waitForTimeout(1_500);
        expect(await form.locator('[role="alert"]').count()).toBe(1);
        expect(await form.locator(".cm-content").textContent()).toContain("5100");
        await form.getByRole("button", { name: "Cancel" }).click();

        await turnAction(page, "edit-state");
        await goOn(page, form);
      } finally {
        await page.context().close();
      }
    }, 120_000);

    it("goes on with a changed value at a pause point", async ({ skip }) => {
      if (!takesState) skip();
      const page = await open();
      try {
        const dot = page.locator(`${S.breakpointDot}[data-bp-node="write"][data-side="before"]`);
        await page.locator(S.node("write")).hover();
        await dot.click();
        await expect.poll(() => dot.getAttribute("data-on")).toBe("true");
        await startRun(page, { claim: "C-307" });
        await page.waitForSelector('[data-testid="composer-bar"][data-phase="paused"]', {
          timeout: 30_000,
        });
        await page.locator('[data-testid="run-edit-state-fork"]').click();
        await goOn(page, page.getByRole("dialog", { name: "Edit state", exact: true }));
      } finally {
        await page.context().close();
      }
    }, 120_000);

    it("names the steps of the graph in the history, with its values, which stays open for the next message", async () => {
      const page = await open();
      try {
        await startRun(page, { claim: "C-307" });
        await ended(page);
        await turnAction(page, "thread-history");
        const points = page.locator('[data-testid="thread-history-checkpoint"]');
        await expect
          .poll(() => points.locator("summary .history-point-title").allTextContents(), {
            timeout: 20_000,
          })
          .toEqual(
            expect.arrayContaining([
              expect.stringMatching(/After review · payout: 4700/),
              expect.stringMatching(/After write · letter: /),
            ]),
          );
        const review = points.filter({ hasText: "After review" }).first();
        await review.locator("summary").first().click();
        expect(await review.locator(".history-fields").textContent()).toMatch(
          /payout4700.*notesseen/,
        );
        await startRun(page, { claim: "C-308" });
        await expect
          .poll(() => page.locator('[data-testid="turn"][data-status="succeeded"]').count(), {
            timeout: 30_000,
          })
          .toBe(2);
        await expect
          .poll(
            () =>
              points
                .locator("summary")
                .allTextContents()
                .then((texts) => texts.length),
            { timeout: 20_000 },
          )
          .toBeGreaterThan(6);
        expect(
          await page.getByRole("dialog", { name: "Thread state history", exact: true }).isVisible(),
        ).toBe(true);
      } finally {
        await page.context().close();
      }
    }, 120_000);

    it("goes on with a changed value from the history, at phone width too", async ({ skip }) => {
      if (!takesState) skip();
      const page = await open(390);
      try {
        await startRun(page, { claim: "C-307" });
        await ended(page);
        await turnAction(page, "thread-history");
        const point = page
          .locator('[data-testid="thread-history-checkpoint"]')
          .filter({ hasText: "Next nodewrite" })
          .first();
        await point.locator("summary").first().click();
        await point.locator('[data-testid="thread-history-edit-state"]').click();
        await goOn(page, page.locator('[data-testid="history-edit-sheet"]'));
      } finally {
        await page.context().close();
      }
    }, 120_000);
  },
);
