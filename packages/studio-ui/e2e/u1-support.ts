// Lane U1's e2e helpers (STUDIO-10X §14.2: each lane's specs are its own files): evidence screenshots at 1440 and 390 in
// light and dark, the density count of calm rule 14, the narrow-screen check of P10, the no-ids check of calm rule 9 and
// axe in both themes. They read the page; nothing here changes it but the emulated colour scheme, which they put back.

import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Page } from "playwright";
import { REPO, type EngineName, type WatchedContext } from "./harness.js";

/** Where lane U1's screenshots go: the repository's ignored `.omega/` tree (STUDIO_U1_EVIDENCE overrides). */
export function evidenceDir(): string {
  const dir = process.env.STUDIO_U1_EVIDENCE ?? path.join(REPO, ".omega", "studio-10x", "s1-u1");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export const WIDTHS = [1440, 390] as const;
export const THEMES = ["light", "dark"] as const;

/**
 * Screenshots the page as it is at 1440 and 390, light and dark (the system theme, as a first visit has it), and returns
 * the widest `scrollWidth` seen at 390 for each theme (P10: never more than 390).
 */
export async function shoot(page: Page, engine: EngineName, name: string, watched: WatchedContext): Promise<{ readonly narrowScroll: number; readonly narrowControls: number }> {
  const before = page.viewportSize() ?? { width: 1280, height: 800 };
  const reported = watched.violations.length;
  let narrowScroll = 0;
  let narrowControls = 0;
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const theme of THEMES) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(120);
      if (width === 390) {
        narrowScroll = Math.max(narrowScroll, await page.evaluate(() => document.documentElement.scrollWidth));
        narrowControls = Math.max(narrowControls, (await countControls(page)).count);
      }
      // caret "initial": Playwright hides the caret with an injected inline style, which this page's CSP refuses (WebKit reports it).
      await page.screenshot({ path: path.join(evidenceDir(), `${engine}-${name}-${width}-${theme}.png`), caret: "initial" });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(before);
  // WebKit's screenshot inserts a <style> element of Playwright's own (caret "initial" or not), which the page's CSP
  // refuses and reports. Only those reports, made while the screenshots were taken, are dropped; resizing and the
  // colour scheme report nothing (checked), and every other report stays for the spec to see.
  if (engine === "webkit") {
    const during = watched.violations.splice(reported);
    watched.violations.push(...during.filter((item) => item.trim() !== "style-src-elem inline"));
  }
  return { narrowScroll, narrowControls };
}

/**
 * Interactive controls at rest (calm rule 14): visible links, buttons, fields and summaries, minus content (agent cards
 * with their chips and ask boxes, and list rows, marked `data-density="content"`).
 */
export function countControls(page: Page): Promise<{ readonly count: number; readonly names: string[] }> {
  return page.evaluate(() => {
    const visible = (element: Element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };
    const controls = [...document.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex='-1'])")]
      .filter((element) => visible(element) && element.closest('[data-density="content"]') === null && element.closest("[inert]") === null);
    return { count: controls.length, names: controls.map((element) => (element.getAttribute("aria-label") ?? element.textContent ?? element.tagName).trim().slice(0, 40)) };
  });
}

/** Ids a default view must not show (calm rule 9): run, thread, checkpoint and trace ids. */
export function idsShown(page: Page): Promise<string[]> {
  return page.evaluate(() => (document.body.innerText.match(/\b(thread|workflow_run|workflow_checkpoint|trace|run)_[0-9a-f-]{6,}/g) ?? []));
}

/** Every target at least 24×24 (calm rule 10), outside text links inside a sentence. */
/** Targets under 24×24 (calm rule 10) in the page, or only inside `scope` (U1's header on a screen other lanes draw). */
export function smallTargets(page: Page, scope = ":root"): Promise<string[]> {
  return page.evaluate((within) => [...document.querySelectorAll(within)].flatMap((root) => [...root.querySelectorAll("button, input, select, summary, a[href]")])
    .filter((element) => {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || element.closest("[inert]") !== null) return false;
      if (element.tagName === "INPUT" && (element as HTMLInputElement).type === "radio") return false;
      return box.width < 24 || box.height < 24;
    })
    .map((element) => `${element.tagName.toLowerCase()} ${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 30)}`), scope);
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

/** axe's findings of moderate impact or worse, in light and dark (the system theme, as a first visit has it). */
export async function axeFindings(page: Page): Promise<string[]> {
  const found: string[] = [];
  for (const theme of THEMES) {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForTimeout(120);
    await page.evaluate(AXE);
    const violations = await page.evaluate(async () => {
      const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
      const result = await axe.run(document, { resultTypes: ["violations"] });
      return result.violations.filter((item) => item.impact !== "minor")
        .map((item) => `${item.impact} ${item.id}: ${item.nodes.map((node: { target: string[] }) => node.target.join(" ")).join(" | ")}`);
    });
    found.push(...violations.map((item) => `${theme}: ${item}`));
  }
  await page.emulateMedia({ colorScheme: "light" });
  return found;
}
