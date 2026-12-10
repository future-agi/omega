// The conversation list's turn row at 1440 (grade B S3): a long turn name ("Replay of Branch 1 from step 1", one level
// under its parent) must not squeeze the status beside it to one letter per line ("D/o/n/e"). In real Chromium with no
// server: the rail's own stylesheets (theme/studio.css, threads/threads.css) and the turn row's markup as ThreadRow.tsx
// draws it, in the 240 px rail of a 1440 x 900 window. The status word stays on one line, whole, and the row does not
// overflow the rail sideways.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const css = ["theme/studio.css", "threads/threads.css"].map((file) => readFileSync(path.join(src, file), "utf8")).join("\n");

let browser: Browser | undefined;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

const row = (name: string, word: string, depth: number) => `
  <li style="padding-inline-start: ${depth * 14}px">
    <button type="button" class="thread-run" data-testid="thread-run">
      <span class="thread-run-name"><span class="thread-run-open"></span><span class="run-tree-relation" aria-label="Replay">↻</span>${name}</span>
      <span class="status-mark tone-success compact"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M2 6l3 3 5-6" /></svg><span class="status-word">${word}</span></span>
    </button>
  </li>`;

async function measure(name: string, word: string, depth: number) {
  const tab = await browser!.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await tab.setContent(`<!doctype html><html><head><style>${css}</style></head><body>
      <aside class="rail"><ol class="thread-runs">${row(name, word, depth)}</ol></aside></body></html>`);
    return await tab.evaluate(() => {
      const word = document.querySelector<HTMLElement>(".status-word")!;
      const button = document.querySelector<HTMLElement>(".thread-run")!;
      const rail = document.querySelector<HTMLElement>(".rail")!;
      const range = document.createRange();
      range.selectNodeContents(word);
      const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
      // The longest word of the status, set alone in the same font: the status is never narrower than it.
      const probe = word.cloneNode() as HTMLElement;
      probe.style.cssText = "position: absolute; white-space: nowrap; visibility: hidden";
      probe.textContent = (word.textContent ?? "").split(" ").sort((a, b) => b.length - a.length)[0] ?? "";
      word.parentElement!.append(probe);
      const longestWord = probe.getBoundingClientRect().width;
      probe.remove();
      return { lines, wordWidth: word.getBoundingClientRect().width, longestWord, buttonRight: button.getBoundingClientRect().right, railRight: rail.getBoundingClientRect().right };
    });
  } finally {
    await tab.close();
  }
}

describe("the rail's turn row keeps its status whole beside a long name", () => {
  it("RAIL-DONE-ONE-LINE: Done stays on one line beside Replay of Branch 1 from step 1 at 1440", async () => {
    const found = await measure("Replay of Branch 1 from step 1", "Done", 1);
    expect(found.lines, "Done is on one line").toBe(1);
    expect(found.wordWidth, "Done is wider than one letter").toBeGreaterThan(20);
    expect(found.buttonRight, "the row stays inside the rail").toBeLessThanOrEqual(found.railRight + 0.5);
  });

  it("RAIL-STATUS-WORDS-WHOLE: a longer status wraps between words, never inside one", async () => {
    const found = await measure("Replay of Branch 1 from step 1", "Waiting for you", 2);
    expect(found.longestWord, "the probe measured a word").toBeGreaterThan(20);
    expect(found.wordWidth, "the longest word fits whole").toBeGreaterThanOrEqual(found.longestWord - 0.5);
    expect(found.lines, "at most one line per word").toBeLessThanOrEqual(3);
    expect(found.buttonRight).toBeLessThanOrEqual(found.railRight + 0.5);
  });
});
