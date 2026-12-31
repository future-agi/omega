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
import { StudioClient } from "@omega/studio-protocol/client";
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
const LONG_PROJECT = "Customer support triage and escalation for the northern region";
let projectId = "";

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
  const token = new URLSearchParams(new URL(server.link).hash.slice(1)).get("t") ?? "";
  const api = new StudioClient({ baseUrl: server.url, token });
  projectId = (await api.createProject({ name: LONG_PROJECT })).id;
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

  it("what is taken off stays off while the fields are open, and Back takes one step", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    let reads = 0;
    page.on("request", (request) => {
      if (request.url().includes("/studio/v1/runs/analytics")) reads += 1;
    });
    /** Longer than a typed time waits before it is taken. */
    const later = () => page.waitForTimeout(900);
    const filters = () => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "");
    try {
      await page.goto(server.link, { waitUntil: "domcontentloaded" });
      await at(page, "entries-home").waitFor();
      await page.evaluate(() => {
        location.hash = "#/runs";
      });
      await at(page, "runs-more-filters").click();
      const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
      const typeFrom = async () => {
        await at(page, "runs-started").selectOption({ label: "Between two times" });
        await at(page, "runs-since").fill(`${day(4)}T09:30`);
        await expect.poll(() => filters().has("since")).toBe(true);
      };
      for (const way of ["runs-chip-remove-started", "runs-filters-clear", "Back"]) {
        await typeFrom();
        if (way === "Back") await page.goBack();
        else await at(page, way).click();
        await expect.poll(() => filters().has("since")).toBe(false);
        await later();
        expect([way, filters().has("since"), await chips(page)]).toEqual([way, false, []]);
      }

      // Both times, then one step back: only the first is left, and it stays so.
      await typeFrom();
      await at(page, "runs-until").fill(`${day(2)}T09:30`);
      await expect.poll(() => filters().has("until")).toBe(true);
      await page.goBack();
      await expect.poll(() => filters().has("until")).toBe(false);
      await later();
      expect([filters().has("since"), filters().has("until")]).toEqual([true, false]);

      // A time that is being typed over is not taken for an empty one.
      await at(page, "runs-since").focus();
      await page.keyboard.press("Backspace");
      await later();
      expect(filters().has("since")).toBe(true);
      await at(page, "runs-chip-remove-started").click();

      await at(page, "runs-feedback-key").fill("no-such-key");
      await page.keyboard.press("Enter");
      await at(page, "runs-chip-remove-feedback").click();
      await expect.poll(() => at(page, "runs-feedback-key").inputValue()).toBe("");
      await at(page, "runs-feedback-key").focus();
      await at(page, "runs-status").focus();
      expect(new URL(page.url()).hash).toBe("#/runs");

      // One press takes a chip off, also from a field that holds typed text; that text is taken as well. Clear all takes both.
      await at(page, "runs-entry").selectOption("(none)");
      await at(page, "runs-feedback-key").click();
      await page.keyboard.type("no-such-key");
      await at(page, "runs-chip-remove-entry").click();
      await expect.poll(() => new URL(page.url()).hash).toBe("#/runs?feedbackKey=no-such-key");
      await at(page, "runs-started").selectOption("between");
      await at(page, "runs-since").fill("2026-01-02T03:04");
      await at(page, "runs-filters-clear").click();
      await later();
      expect(new URL(page.url()).hash).toBe("#/runs");
      expect(await at(page, "runs-feedback-key").inputValue()).toBe("");

      // The models are asked for once, however often the fields are opened: the answer is dear with many runs.
      for (let n = 0; n < 3; n += 1) {
        await at(page, "runs-more-filters").click();
        await at(page, "runs-more-fields").waitFor({ state: "detached" });
        await at(page, "runs-more-filters").click();
        await at(page, "runs-more-fields").waitFor();
      }
      await expect
        .poll(() => page.locator('[data-testid="runs-model"] option').count())
        .toBeGreaterThan(1);
      expect(reads).toBe(1);
      expect([watched.errors, watched.violations, watched.elsewhere]).toEqual([[], [], []]);
    } finally {
      await watched.context.close();
    }
  }, 90_000);

  it.each([
    [360, "long"],
    [390, "long"],
    [360, "short"],
    [390, "short"],
    [430, "short"],
    [599, "short"],
  ])(
    "every filter stays inside a window %i px wide, with %s names",
    async (width, names) => {
      const watched = await watchedContext(browser, { viewport: { width, height: 800 } });
      const page = await watched.context.newPage();
      try {
        await page.goto(server.link, { waitUntil: "domcontentloaded" });
        await at(page, "entries-home").waitFor();
        const query = new URLSearchParams({
          project: projectId,
          entry: "agent-".padEnd(70, "a"),
          model: "provider:model-".padEnd(80, "m"),
        });
        await page.evaluate(
          (hash) => {
            location.hash = hash;
          },
          names === "long" ? `#/runs?${query}` : "#/runs",
        );
        await at(page, "runs-more-filters").click();
        await at(page, "runs-more-fields").waitFor();
        await expect
          .poll(() => page.locator('[data-testid="runs-project"] option:checked').innerText())
          .toBe(names === "long" ? LONG_PROJECT : "All projects");
        await at(page, "runs-started").selectOption({ label: "Between two times" });
        await at(page, "runs-until").waitFor();
        const past = await page.evaluate(() =>
          [...document.querySelectorAll(".runs-content *")]
            .map(
              (item) =>
                [
                  item.getAttribute("data-testid") ?? item.className,
                  Math.round(item.getBoundingClientRect().right),
                ] as const,
            )
            .filter(([, right]) => right > document.documentElement.clientWidth - 8),
        );
        expect(past).toEqual([]);
        expect(await sideways(page)).toBe(0);
        await settledLook(page);
        await screenshotAsIs(
          page,
          engine,
          path.join(artifactsDir(), `runs-filters-${names}-${engine}-${width}.png`),
          watched,
        );
      } finally {
        await watched.context.close();
      }
    },
    60_000,
  );
});
