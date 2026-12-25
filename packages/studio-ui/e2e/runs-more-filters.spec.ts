// The Runs page's filters in a real browser against the built omega dev, over 60 made-up runs of the last six days (three
// agents, three models, a share of them failed: the studio package's dev seed). Each filter is checked against the server's own
// answer to the same question. It runs in every engine, at 1440x900 and at 390x844 (a phone, by touch size), and checks that a
// reload and Back keep the filters, that the keyboard takes one off, that the page never scrolls sideways, and the panel with
// axe in light and dark. No provider is called.
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioRunAnalytics, StudioRunListPage } from "@omega/studio-protocol";
import {
  artifactsDir,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  settledLook,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";
import { seedRuns } from "./monitor-support.js";
import { screenshotAsIs } from "./u2-support.js";

const DAY = 86_400_000;
const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;

const ask = async <T>(route: string): Promise<T> => {
  const answer = await fetch(`${server.url}${route}`, {
    headers: {
      authorization: `Bearer ${new URLSearchParams(new URL(server.link).hash.slice(1)).get("t")}`,
    },
  });
  expect(answer.status, route).toBe(200);
  return (await answer.json()) as T;
};
const count = async (query: string) =>
  (await ask<StudioRunListPage>(`/studio/v1/runs?${query}&limit=1`)).total;

beforeAll(async () => {
  ws = await workspace("runs-more-filters");
  seedRuns(ws.project, ws.env, {
    until: new Date(Date.now() - 3_600_000).toISOString(),
    days: 6,
    runs: 60,
  });
  server = await startDev(ws.project, ws.env);
}, 120_000);
afterAll(async () => {
  killAllDevServers();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const at = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const chips = (page: Page) => page.locator("[data-chip] .runs-chip-words").allInnerTexts();
/** The list has been read: how many runs it says there are, 0 for its words for none. */
const total = async (page: Page): Promise<number> => {
  await page.getByText("Loading runs…").waitFor({ state: "detached" });
  if ((await at(page, "runs-empty").count()) > 0) return 0;
  return Number(/of (\d+)$/.exec(await at(page, "runs-count").innerText())![1]);
};
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

describe.each(e2eEngines())("the Runs page's filters in %s", (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchEngine(engine, ws.env);
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it.each([
    [1440, 900],
    [390, 844],
  ])(
    "finds runs by error, time, agent, model and feedback at %ix%i",
    async (width, height) => {
      const watched = await watchedContext(browser, {
        viewport: { width, height },
        timezoneId: "Asia/Kolkata",
        ...(width < 600 && engine !== "firefox" ? { isMobile: true, hasTouch: true } : {}),
      });
      const page = await watched.context.newPage();
      const shot = async (state: string) => {
        await settledLook(page);
        await screenshotAsIs(
          page,
          engine,
          path.join(artifactsDir(), `runs-filters-${engine}-${width}-${state}.png`),
          watched,
        );
      };
      try {
        await page.goto(`${server.link}`, { waitUntil: "domcontentloaded" });
        await at(page, "entries-home").waitFor();
        await page.evaluate(() => {
          location.hash = "#/runs";
        });
        const every = await total(page);
        expect(every).toBe(
          await count(
            "status=succeeded,failed,cancelled,interrupted,running,waiting,queued,paused",
          ),
        );

        await at(page, "runs-more-filters").click();
        const analytics = await ask<StudioRunAnalytics>(
          `/studio/v1/runs/analytics?by=model&bucket=day&since=${new Date(Date.now() - 30 * DAY).toISOString()}&until=${new Date().toISOString()}`,
        );
        const models = [
          ...new Set(
            analytics.buckets.flatMap((bucket) => bucket.groups.map((group) => group.key)),
          ),
        ];
        await expect
          .poll(() => page.locator('[data-testid="runs-model"] option').count())
          .toBe(models.length + 1);
        const model = models.find((key) => !key.startsWith("("))!;

        // One filter after the other, each against the server's own count; two rows of runs never mix.
        await at(page, "runs-status").selectOption({ label: "Failed or interrupted" });
        await expect.poll(() => total(page)).toBe(await count("status=failed,interrupted"));
        await at(page, "runs-model").selectOption(model);
        await expect
          .poll(() => total(page))
          .toBe(await count(`status=failed,interrupted&model=${encodeURIComponent(model)}`));
        const since = new Date(Date.now() - 3 * DAY);
        since.setUTCSeconds(0, 0);
        await at(page, "runs-started").selectOption({ label: "Between two times" });
        await at(page, "runs-since").fill(
          new Date(since.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 16),
        );
        const both = `status=failed,interrupted&model=${encodeURIComponent(model)}&since=${since.toISOString()}`;
        await expect
          .poll(() => page.url())
          .toContain(`since=${encodeURIComponent(since.toISOString())}`);
        await expect.poll(() => total(page)).toBe(await count(both));
        expect(await chips(page)).toEqual([
          expect.stringMatching(/^Started: from /),
          `Model: ${model}`,
        ]);
        expect(await sideways(page)).toBe(0);
        await shot("light");

        // A reload shows the same list with the fields closed; Back takes the last filter off.
        const url = page.url();
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect.poll(() => total(page)).toBe(await count(both));
        expect(page.url()).toBe(url);
        expect(await at(page, "runs-more-fields").count()).toBe(0);
        await page.goBack();
        await expect.poll(() => chips(page)).toEqual([`Model: ${model}`]);

        // The keyboard takes a filter off, and stays in the page.
        await at(page, "runs-chip-remove-model").focus();
        await page.keyboard.press("Enter");
        await expect.poll(() => chips(page)).toEqual([]);
        expect(
          await page.evaluate(() => (document.activeElement as HTMLElement).dataset.testid),
        ).toBe("runs-more-filters");
        await page.keyboard.press("Enter");
        await at(page, "runs-more-fields").waitFor();

        // An agent, then feedback that no run has.
        await at(page, "runs-status").selectOption("");
        await at(page, "runs-started").selectOption({ label: "Last 7 days" });
        await expect.poll(() => total(page)).toBe(every);
        await at(page, "runs-entry").selectOption({ label: "No agent" });
        await expect.poll(() => total(page)).toBe(await count("entry=(none)"));
        await at(page, "runs-entry").selectOption("");
        await at(page, "runs-feedback-key").fill("no-such-key");
        await page.keyboard.press("Enter");
        await expect.poll(() => at(page, "runs-empty").count()).toBe(1);
        expect(await at(page, "runs-empty").innerText()).toBe("No runs match these filters.");
        expect(await chips(page)).toEqual(["Started: Last 7 days", "Feedback: no-such-key"]);

        for (const colorScheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme });
          await settledLook(page);
          await page.evaluate(AXE);
          const found = await page.evaluate(async () => {
            const axe = (
              window as unknown as {
                axe: {
                  run(
                    context: object,
                    options: object,
                  ): Promise<{
                    violations: { impact: string; id: string; nodes: { target: string[] }[] }[];
                  }>;
                };
              }
            ).axe;
            return (
              await axe.run({ include: [[".runs-content"]] }, { resultTypes: ["violations"] })
            ).violations.map(
              (item) =>
                `${item.impact} ${item.id} ${item.nodes.map((node) => node.target.join(" ")).join(" | ")}`,
            );
          });
          expect(found, colorScheme).toEqual([]);
        }
        await shot("dark");
        if (width < 600) {
          const small = await page
            .locator(
              ".runs-more-fields :is(select, input), .runs-chip button, .runs-filters > button",
            )
            .evaluateAll((items) =>
              items
                .map((item) => [
                  item.getAttribute("data-testid"),
                  item.getBoundingClientRect().height,
                ])
                .filter(([, high]) => (high as number) < 44),
            );
          expect(small).toEqual([]);
        }
        await at(page, "runs-filters-clear").click();
        await expect.poll(() => total(page)).toBe(every);
        expect(new URL(page.url()).hash).toBe("#/runs");
        expect([watched.errors, watched.violations, watched.elsewhere]).toEqual([[], [], []]);
      } finally {
        await watched.context.close();
      }
    },
    120_000,
  );
});
