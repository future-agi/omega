// Evaluator registry, through the real sheet and built omega dev. No evaluator routes are mocked:
// every saved spec is checked over HTTP, including both immutable versions after an invalid edit.
// The fixture router uses its deterministic function model only to expose the answer's workspace menu.
// Chromium proof: STUDIO_E2E_ENGINES=chromium; the suite also respects the harness's other selected engines.

import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Locator, Page, Browser } from "playwright";
import type { StudioEvaluatorList, StudioEvaluatorVersion } from "@omega/studio-protocol/client";
import { calmViolations, openEntry, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import {
  artifactsDir, e2eEngines, launchEngine, startDev, watchedContext, workspace,
  type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const NAME = "route-health";
const JUDGE_V1: StudioEvaluatorVersion["judge"] = { kind: "workflow.status", params: { status: "succeeded" } };
const JUDGE_V2: StudioEvaluatorVersion["judge"] = { kind: "workflow.no_failed_steps" };
const REGISTRY = "/studio/v1/evaluators";
const EVALUATOR = `${REGISTRY}/${NAME}`;
const sheet = (page: Page): Locator => page.getByRole("dialog", { name: "Evaluators", exact: true });
const choice = (page: Page): Locator => sheet(page).getByTestId("evaluator-choice").filter({ hasText: NAME });

/** Use the editor's actual keyboard/input events, not its internal state or a mocked save. */
async function replaceSpec(page: Page, text: string): Promise<void> {
  await sheet(page).locator('[data-testid="fork-editor"][data-state="ready"]').waitFor();
  const editor = sheet(page).getByTestId("fork-editor-input");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText(text);
  await expect.poll(() => editor.innerText()).toBe(text);
}

async function shownSpec(page: Page): Promise<unknown> {
  return JSON.parse(await sheet(page).getByTestId("evaluator-spec").innerText()) as unknown;
}

async function versionOptions(page: Page): Promise<string[]> {
  return sheet(page).getByTestId("evaluator-version").locator("option").allTextContents();
}

describe.each(e2eEngines())("Evaluator registry in %s (built omega dev; real registry routes)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`evaluators-${engine}`);
    dev = await startDev(ws.project, ws.env);
    // Tests… appears only after the agent has a test. This hand-written fixture makes that adjacent
    // action available without populating the evaluator registry or depending on another e2e spec.
    await dev.api<unknown>("/studio/v1/datasets/evaluator-menu/rows", { input: { question: "Which lane?" } });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    // Stop only this suite's server, before awaiting anything (never kill another engine's dev).
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function openPage(): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await openEntry(page, "router");
    await page.locator(S.field("/question")).fill("Which lane?");
    await page.locator(S.runSubmit).click();
    await waitForRunStatus(page, "succeeded");
    return { watched, page };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  async function evidence(page: Page, name: string): Promise<void> {
    // WebKit's screenshot style element can itself report a CSP violation; evidence is Chromium-only.
    if (engine === "chromium") {
      await page.screenshot({ path: path.join(artifactsDir(), `evaluators-${name}-${engine}.png`), caret: "initial" });
    }
  }

  async function openEvaluators(page: Page): Promise<void> {
    await page.locator(S.turnMenu).last().click();
    const tests = page.getByTestId("turn-action-tests");
    const evaluators = page.getByTestId("turn-action-evaluators");
    await tests.waitFor();
    await evaluators.waitFor();
    expect(await tests.innerText()).toBe("Tests…");
    expect(await evaluators.innerText()).toBe("Evaluators…");
    expect(await tests.evaluate((element) => element.nextElementSibling?.getAttribute("data-testid")))
      .toBe("turn-action-evaluators");
    await evaluators.click();
    await sheet(page).waitFor();
  }

  async function saveVersion(page: Page, version: number, judge: StudioEvaluatorVersion["judge"]): Promise<void> {
    await replaceSpec(page, JSON.stringify(judge, null, 2));
    await sheet(page).getByTestId("evaluator-save").click();
    await sheet(page).getByTestId("evaluator-save").waitFor({ state: "detached" });
    await expect.poll(() => choice(page).innerText()).toContain(`Version ${version} · ${judge.kind}`);
    expect(await sheet(page).getByTestId("evaluator-choice").count()).toBe(1);
    await expect.poll(() => sheet(page).getByTestId("evaluator-version").inputValue()).toBe(String(version));
    await expect.poll(() => shownSpec(page)).toEqual(judge);
  }

  it("opens Evaluators beside Tests, saves two immutable versions, rejects an invalid spec, and browses read-only at 390px", async () => {
    const { watched, page } = await openPage();

    // A fresh registry, opened from the workspace rather than by injecting UI state or a deep link.
    expect(await dev.api<StudioEvaluatorList>(REGISTRY)).toEqual({ evaluators: [], total: 0 });
    await openEvaluators(page);
    await sheet(page).getByText("No evaluators yet.", { exact: true }).waitFor();
    expect(await sheet(page).getByTestId("evaluator-choice").count()).toBe(0);
    await sheet(page).getByRole("button", { name: "New evaluator", exact: true }).waitFor();
    await evidence(page, "empty");

    // Version 1 is created through the sheet; its exact judge is then read from the real HTTP API.
    await sheet(page).getByTestId("evaluator-new").click();
    await sheet(page).getByTestId("evaluator-name").fill(NAME);
    await saveVersion(page, 1, JUDGE_V1);
    const firstList = await dev.api<StudioEvaluatorList>(REGISTRY);
    expect(firstList).toMatchObject({ total: 1, evaluators: [{ name: NAME, version: 1, judge: JUDGE_V1 }] });
    expect(firstList.evaluators).toHaveLength(1);
    const first = await dev.api<StudioEvaluatorVersion>(`${EVALUATOR}/versions/1`);
    expect(first).toEqual(firstList.evaluators[0]);
    expect(await versionOptions(page)).toEqual(["Version 1"]);
    await evidence(page, "version-1");

    // New version starts from the latest stored spec and cannot silently rename the evaluator.
    await sheet(page).getByRole("button", { name: "New version", exact: true }).click();
    await sheet(page).locator('[data-testid="fork-editor"][data-state="ready"]').waitFor();
    expect(await sheet(page).getByTestId("evaluator-name").inputValue()).toBe(NAME);
    expect(await sheet(page).getByTestId("evaluator-name").isDisabled()).toBe(true);
    const seeded: unknown = JSON.parse(await sheet(page).getByTestId("fork-editor-input").innerText());
    expect(seeded).toEqual(JUDGE_V1);
    await saveVersion(page, 2, JUDGE_V2);
    const secondList = await dev.api<StudioEvaluatorList>(REGISTRY);
    expect(secondList).toMatchObject({ total: 1, evaluators: [{ name: NAME, version: 2, judge: JUDGE_V2 }] });
    expect(secondList.evaluators).toHaveLength(1);
    const second = await dev.api<StudioEvaluatorVersion>(`${EVALUATOR}/versions/2`);
    expect(second).toEqual(secondList.evaluators[0]);
    expect(await dev.api<StudioEvaluatorVersion>(EVALUATOR)).toEqual(second);
    expect(await dev.api<StudioEvaluatorVersion>(`${EVALUATOR}/versions/1`)).toEqual(first);
    expect(await versionOptions(page)).toEqual(["Version 2", "Version 1"]);
    await evidence(page, "version-2");
    await sheet(page).getByTestId("evaluator-version").selectOption("1");
    await expect.poll(() => shownSpec(page)).toEqual(JUDGE_V1);
    await evidence(page, "earlier-version");
    await sheet(page).getByTestId("evaluator-version").selectOption("2");
    await expect.poll(() => shownSpec(page)).toEqual(JUDGE_V2);

    // Syntactically valid JSON with an unsupported judge kind must fail inline, not create version 3.
    await sheet(page).getByTestId("evaluator-next").click();
    await replaceSpec(page, JSON.stringify({ kind: "not-a-judge" }, null, 2));
    await sheet(page).getByTestId("evaluator-save").click();
    const form = sheet(page).getByRole("form", { name: "New version", exact: true });
    const problem = form.getByRole("alert");
    await problem.waitFor();
    expect(await problem.innerText()).toContain("$.judge.kind: invalid experiment evaluator spec");
    expect(await form.getByTestId("evaluator-save").isEnabled()).toBe(true);
    await evidence(page, "invalid-spec");
    // The list contains latest versions, not a version count: inspect the immutable version routes too.
    expect(await dev.api<StudioEvaluatorList>(REGISTRY)).toEqual(secondList);
    expect(await dev.api<StudioEvaluatorVersion>(`${EVALUATOR}/versions/1`)).toEqual(first);
    expect(await dev.api<StudioEvaluatorVersion>(`${EVALUATOR}/versions/2`)).toEqual(second);
    const absent = await fetch(`${dev.url}${EVALUATOR}/versions/3`, {
      headers: { authorization: `Bearer ${dev.token}` }
    });
    expect(absent.status).toBe(404);
    const absentBody: unknown = await absent.json();
    expect(absentBody).toMatchObject({ error: { code: "version_not_found" } });
    await sheet(page).getByTestId("evaluator-cancel").click();
    await expect.poll(() => versionOptions(page)).toEqual(["Version 2", "Version 1"]);
    await expect.poll(() => calmViolations(page)).toEqual([]);

    // Reopen from the same workspace at phone width: actual browsing still works, creation does not show.
    await sheet(page).getByTestId("evaluators-close").click();
    await sheet(page).waitFor({ state: "detached" });
    await page.setViewportSize({ width: 390, height: 844 });
    await openEvaluators(page);
    await choice(page).waitFor();
    await choice(page).click();
    await expect.poll(() => shownSpec(page)).toEqual(JUDGE_V2);
    expect(await page.evaluate(() => window.innerWidth)).toBe(390);
    expect(await choice(page).innerText()).toContain("Version 2 · workflow.no_failed_steps");
    await sheet(page).getByText("Browse evaluators here. Creating versions needs a connected, wider page with a working agent.", { exact: true }).waitFor();
    for (const id of ["evaluator-new", "evaluator-next", "evaluator-save", "evaluator-name", "fork-editor-input", "evaluator-delete", "evaluator-delete-confirm"]) {
      expect(await sheet(page).getByTestId(id).count(), `${id} is absent at 390px, not disabled`).toBe(0);
    }
    expect(await sheet(page).getByRole("button", { name: "New evaluator", exact: true }).count()).toBe(0);
    expect(await sheet(page).getByRole("button", { name: "New version", exact: true }).count()).toBe(0);
    expect(await versionOptions(page)).toEqual(["Version 2", "Version 1"]);
    await evidence(page, "narrow-latest");
    await sheet(page).getByTestId("evaluator-version").selectOption("1");
    await expect.poll(() => shownSpec(page)).toEqual(JUDGE_V1);
    await evidence(page, "narrow-earlier");
    expect(await dev.api<StudioEvaluatorList>(REGISTRY)).toEqual(secondList);
    await expect.poll(() => calmViolations(page)).toEqual([]);

    // Back on a writable page, deletion requires inline confirmation and removes the stored evaluator.
    await page.setViewportSize({ width: 1280, height: 900 });
    await sheet(page).getByTestId("evaluator-delete").click();
    await sheet(page).getByText(`Delete ${NAME} and all its versions?`, { exact: true }).waitFor();
    expect(await dev.api<StudioEvaluatorList>(REGISTRY)).toEqual(secondList);
    await sheet(page).getByTestId("evaluator-delete-cancel").click();
    expect(await dev.api<StudioEvaluatorList>(REGISTRY)).toEqual(secondList);
    await sheet(page).getByTestId("evaluator-delete").click();
    await sheet(page).getByTestId("evaluator-delete-confirm").click();
    await sheet(page).getByText("No evaluators yet.", { exact: true }).waitFor();
    expect(await sheet(page).getByTestId("evaluator-choice").count()).toBe(0);
    expect(await dev.api<StudioEvaluatorList>(REGISTRY)).toEqual({ evaluators: [], total: 0 });
    await evidence(page, "deleted");
    await expect.poll(() => calmViolations(page)).toEqual([]);
    await finish(watched);
  }, 120_000);
});
