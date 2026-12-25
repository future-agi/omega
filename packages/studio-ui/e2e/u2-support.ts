// Lane U2's e2e helpers (STUDIO-10X §14.2: each lane's specs are its own files): evidence screenshots at 1440 and 390,
// light and dark, under `.omega/studio-10x/s1-u2/`; the calm checks the story's states are held to (one filled button,
// no ids in a default view, no horizontal scroll at 390, every target at least 24×24, nothing serious from axe in light
// or dark); and the Support sample's
// workspace for the live suite. They read the page; nothing here changes it.

import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Page } from "playwright";
import { linkProjectModules, REPO, workspace, type EngineName, type WatchedContext } from "./harness.js";

/** Where lane U2's evidence goes: the repository's ignored `.omega/` tree (STUDIO_U2_EVIDENCE overrides). */
export function evidenceDir(): string {
  const dir = process.env.STUDIO_U2_EVIDENCE ?? path.join(REPO, ".omega", "studio-10x", "s1-u2");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Screenshots the page at 1440 and 390, light and dark; returns the widest scrollWidth seen at 390 (P10: at most 390).
 * Measured, never hidden: what the story's own scroller would cut off sideways counts too (the viewport plus that excess).
 */
export async function shoot(page: Page, engine: EngineName, name: string, watched: WatchedContext): Promise<number> {
  const before = page.viewportSize() ?? { width: 1440, height: 900 };
  let narrow = 0;
  for (const width of [1440, 390] as const) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    // WebKit under the test driver changes the viewport without firing the window's resize event (a probe counted 0
    // resize and 0 media-query change events), and a real browser fires it on a viewport change.
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(150);
      if (width === 390) {
        narrow = Math.max(narrow, await page.evaluate(() => {
          const story = document.querySelector(".story-scroll");
          const hidden = story === null ? 0 : Math.max(0, story.scrollWidth - story.clientWidth);
          return Math.max(document.documentElement.scrollWidth, window.innerWidth + hidden);
        }));
      }
      await screenshotAsIs(page, engine, path.join(evidenceDir(), `${engine}-${name}-${width}-${theme}.png`), watched);
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(before);
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await page.waitForTimeout(150);
  return narrow;
}

/**
 * One screenshot of the page as it is (size, theme, caret), for the evidence. Every WebKit screenshot appends a
 * `<style>` of Playwright's own to sync animations (playwright-core 1.60 `inPagePrepareForScreenshots`; Chromium and
 * Firefox do not), which the page's CSP refuses and reports as `style-src-elem inline`: only the reports made during
 * this screenshot go, so a spec that shoots mid-test still fails on any CSP violation of the page's own. The page is
 * asked one more question first: its answer comes after every report the page queued before it, so none arrives late.
 */
export async function screenshotAsIs(page: Page, engine: EngineName, file: string, watched: WatchedContext): Promise<void> {
  const reported = watched.violations.length;
  await page.screenshot({ path: file, caret: "initial" });
  if (engine !== "webkit") return;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  const during = watched.violations.splice(reported);
  watched.violations.push(...during.filter((item) => item.trim() !== "style-src-elem inline"));
}

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

/** axe's serious and critical findings on the page as it is now, in light and dark (the page follows the system's). */
export async function axeSerious(page: Page): Promise<string[]> {
  const found: string[] = [];
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    // The longest colour transition of the page takes 150 ms: measured sooner, a colour is still on its way.
    await page.waitForTimeout(300);
    await page.evaluate(AXE);
    found.push(...await page.evaluate(async (scheme) => {
      const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
      const result = await axe.run(document, { resultTypes: ["violations"] });
      return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
        .map((item) => `${scheme} ${item.id}: ${item.nodes.map((node: { target: string[] }) => node.target.join(" ")).join(" | ")}`);
    }, theme));
  }
  await page.emulateMedia({ colorScheme: "light" });
  return found;
}

/**
 * What a stalled wait saw, as one line: each turn's number and status, the composer's message, state and Run/Send
 * button, the problems shown, the address, and the page's last requests (paths only): a stall reads as evidence.
 */
export async function pageSeen(page: Page, watched?: WatchedContext): Promise<string> {
  const seen = await page.evaluate(() => ({
    turns: [...document.querySelectorAll('[data-testid="turn"]')].map((turn) => `${turn.getAttribute("data-turn")}:${turn.getAttribute("data-status")}`),
    message: (document.querySelector('[data-testid="composer-message"]') as HTMLTextAreaElement | null)?.value ?? null,
    composer: (document.querySelector(".composer") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").slice(0, 200) ?? null,
    submit: (() => {
      const button = document.querySelector('[data-testid="run-submit"]');
      return button === null ? null : `${button.textContent?.trim() ?? ""} busy=${button.getAttribute("aria-busy")} ${button.getAttribute("data-variant")}`;
    })(),
    problems: [...document.querySelectorAll('[role="alert"]')].map((item) => (item as HTMLElement).innerText),
    hash: window.location.hash.split("?")[0]
  }));
  const requests = watched?.requests.slice(-6).map((item) => new URL(item.url).pathname) ?? [];
  return JSON.stringify({ ...seen, requests });
}

/** Waits for turn `turn` to have `status`; when it does not in time, the error says what the page showed instead. */
export async function untilTurn(page: Page, turn: number, status: string, watched?: WatchedContext, timeout = 30_000): Promise<void> {
  await page.waitForSelector(`[data-testid="turn"][data-turn="${turn}"][data-status="${status}"]`, { timeout })
    .catch(async (error: unknown) => { throw new Error(`turn ${turn} is not ${status}: ${await pageSeen(page, watched)}`, { cause: error }); });
}

/** Visible filled buttons (calm rule 2: one per state). */
export function filledButtons(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('button[data-variant="primary"]')]
    .filter((element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0; })
    .map((element) => element.textContent?.trim() ?? ""));
}

/** Ids the story shows outside the Raw level (calm rule 9): run, thread, checkpoint and trace ids. */
export function idsInStory(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const story = document.querySelector('[data-testid="story"]');
    const text = (story as HTMLElement | null)?.innerText ?? "";
    const raw = [...document.querySelectorAll('[data-testid="raw-events"]')].map((element) => (element as HTMLElement).innerText).join("\n");
    return (text.replace(raw, "").match(/\b(thread|workflow_run|workflow_checkpoint|trace|run|tool_call)_[0-9a-f-]{6,}/g) ?? []);
  });
}

/** Story targets smaller than 24×24 (calm rule 10), outside text inside a sentence. */
export function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('[data-testid="story"] button, [data-testid="story"] textarea, [data-testid="story"] input')]
    .filter((element) => {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      if (element.tagName === "INPUT" && ["checkbox", "radio"].includes((element as HTMLInputElement).type)) return false;
      return box.width < 24 || box.height < 23.5;
    })
    .map((element) => `${element.tagName.toLowerCase()} ${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 30)}`));
}

/** The Support sample (lane L5's support-desk), when this build has it: its folder, or STUDIO_U2_SAMPLES. */
export function samplesFolder(): string | undefined {
  const own = process.env.STUDIO_U2_SAMPLES ?? path.join(REPO, "packages", "studio", "samples", "support-desk");
  return existsSync(path.join(own, "omega.studio.json")) ? own : undefined;
}

/** A copy of the Support sample with the harness's temp HOME/XDG; `credentials` (a path, never printed) for live runs. */
export async function samplesWorkspace(name: string, credentials: string | undefined): Promise<{ dir: string; project: string; env: NodeJS.ProcessEnv }> {
  const samples = samplesFolder();
  if (samples === undefined) throw new Error("The Support sample is not in this build (lane L5's packages/studio/samples/support-desk).");
  const base = await workspace(name);
  const project = path.join(base.dir, "support-desk");
  cpSync(samples, project, { recursive: true, filter: (source) => !source.includes(`${path.sep}.omega`) && !source.endsWith("node_modules") });
  if (!existsSync(path.join(project, "node_modules"))) linkProjectModules(project);
  return { dir: base.dir, project, env: { ...base.env, ...(credentials === undefined ? {} : { GOOGLE_APPLICATION_CREDENTIALS: credentials }) } };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Selects `nodeId`'s step row in the turn of `runId`, as a person does on the conversation page: the turn's steps group is
 * unfolded first (an ended turn folds it), then the row is clicked, which selects its node and opens its panel.
 */
export async function clickStepRow(page: Page, runId: string, nodeId: string): Promise<void> {
  const turn = page.locator(`[data-testid="turn"][data-run-id="${runId}"]`);
  await turn.waitFor();
  const group = turn.locator('[data-testid="steps-group"]');
  await group.waitFor();
  if (await group.getAttribute("data-open") !== "true") await group.locator('[data-testid="steps-toggle"]').click();
  await turn.locator(`[data-testid="step-row"][data-kind="step"][data-step-node="${nodeId}"] .step-main`).last().click();
}

/** The threads rail is closed by default beside the story: a page that reads its rows opens it before it loads. */
export async function openRailOnLoad(page: Page): Promise<void> {
  await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
}
