// A saved point's state in Details keeps readable lines in real Chromium: in the history dock at 1440 (its narrowest,
// 300 px, threads.css .map-pane > .thread-history-dock) and in the full-width drawer at 390. The state has the shape a
// nested workflow saves (a child run's checkpoints with long unspaced ids, steps inside steps) plus a long sentence. The
// markup is the Details' own (a row that wraps anywhere, the history-fields list, HistoryValue), laid out with the
// shipped stylesheets, so no running server is needed.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HistoryValue } from "../src/threads/HistoryValue.js";
import { readableValue } from "../src/threads/history-value.js";

const sheet = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const css = ["theme/studio.css", "story/story.css", "receipts/receipts.css", "threads/threads.css", "threads/history-value.css", "state/inspect.css"].map(sheet).join("\n");

const sentence = "The research step read the topic, called the tool once, and handed its result to the final step without asking anyone for help.";
const id = (kind: string, n: number) => `${kind}_${n}dc3ef41-9916-4233-8791-0c6651209e4${n}`;
const call = { id: id("tool_call", 3), name: "echo_env", ok: true, content: { name: "STUDIO_FIXTURE_VAR", value: "[redacted]" }, metadata: { durationMs: 0 } };
const step = (nodeId: string, kind: string, superstep: number, output: unknown) => ({ nodeId, kind, status: "succeeded", superstep,
  startedAt: "2026-11-25T04:40:31.472Z", endedAt: "2026-11-25T04:40:31.477Z", input: { topic: "alpha" }, output });
const checkpoint = (n: number) => ({ id: id("workflow_checkpoint", n), phase: "after_superstep", superstep: n, createdAt: "2026-11-25T04:40:31.505Z",
  completedNodeIds: ["input", "echo"], scheduledNodeIds: ["input", "echo"], matchedEdgeIds: ["input-echo", "echo-deep"], nextNodeIds: ["deep"],
  state: { input: { topic: "alpha" }, nodes: { input: { topic: "alpha" }, echo: call }, steps: [step("input", "input", 0, { topic: "alpha" })] } });
const state = {
  input: { topic: "alpha" },
  summary: sentence,
  nodes: { input: { topic: "alpha" }, research: call, final: call },
  steps: [step("input", "input", 0, { topic: "alpha" }),
    { ...step("research", "workflow", 1, call), childRuns: [{ workflowId: "research", runId: id("workflow_run", 5), traceId: id("trace", 6),
      status: "succeeded", agentRuns: 0, checkpoints: [0, 1, 2, 3].map(checkpoint), steps: [step("input", "input", 0, { topic: "alpha" }), step("echo", "tool", 1, call)] }] },
    step("final", "output", 2, call)]
};

/** The Details of one saved point as ThreadHistoryDrawer lays it out: a row that wraps anywhere, then the fields list. */
const details = () => <div role="group" style={{ overflowWrap: "anywhere" }}><details className="receipt" open><summary className="receipt-what">After Research</summary>
  <dl className="history-fields"><dt>Turn</dt><dd>Turn 1</dd><dt>Step</dt><dd>3</dd>
    {Object.entries(state).map(([key, value]) => [<dt key={`t${key}`}>{key}</dt>, <dd key={`d${key}`} data-testid="history-state-field"><HistoryValue label={key} value={value} /></dd>])}
  </dl></details></div>;
const dock = renderToStaticMarkup(<div className="map-pane" style={{ width: 660, height: 900 }}><div className="map-view" />
  <aside className="drawer thread-history-dock"><div className="drawer-body">{details()}</div></aside></div>);
const phone = renderToStaticMarkup(<aside className="drawer thread-history-dock"><div className="drawer-body">{details()}</div></aside>);
const page = (body: string) => `<!doctype html><meta name="viewport" content="width=device-width"><style>${css}</style><body>${body}</body>`;

let browser: Browser | undefined;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

/** The whole text of every indented-JSON box in document order, as HistoryValue shows it after Show all. */
function jsonTexts(value: unknown, depth = 0): string[] {
  const readable = readableValue(value, depth);
  if (readable.kind === "json") return [readable.text];
  return readable.kind === "fields" ? readable.fields.flatMap((field) => jsonTexts(field.value, depth + 1)) : [];
}
const expanded = Object.values(state).flatMap((value) => jsonTexts(value));

/** Each indented-JSON box after Show all (its full text, as the component renders it open), measured in its pane. */
async function measureOpen(width: number, height: number, body: string) {
  const tab = await browser!.newPage({ viewport: { width, height } });
  try {
    await tab.setContent(page(body));
    return await tab.evaluate((texts) => {
      const pres = [...document.querySelectorAll<HTMLElement>("[data-testid=history-state-field] pre")];
      pres.forEach((pre, index) => { pre.textContent = texts[index] ?? ""; });
      const html = document.documentElement;
      return { count: pres.length, texts: texts.length, viewport: innerHeight, pageScroll: html.scrollWidth, pageClient: html.clientWidth,
        boxes: pres.map((pre) => ({ height: pre.getBoundingClientRect().height, scrollHeight: pre.scrollHeight, clientHeight: pre.clientHeight,
          scrollWidth: pre.scrollWidth, clientWidth: pre.clientWidth, overflowX: getComputedStyle(pre).overflowX, overflowY: getComputedStyle(pre).overflowY,
          tabIndex: pre.tabIndex, name: pre.getAttribute("aria-label") ?? "" })) };
    }, expanded);
  } finally { await tab.close(); }
}

/** Every soft-wrapped line of every state text: its characters, and the narrowest such line. */
async function measure(width: number, height: number, body: string) {
  const tab = await browser!.newPage({ viewport: { width, height } });
  try {
    await tab.setContent(page(body));
    return await tab.evaluate(() => {
      const short: string[] = [];
      let lines = 0;
      for (const box of document.querySelectorAll("[data-testid=history-state-field]")) {
        const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const text = node.textContent ?? "";
          if (text.trim().length < 20 || node.parentElement?.closest("button") !== null) continue;
          // Group the characters by the line box they sit on; a line that ends in a hard break or the text's end may be short.
          const range = document.createRange();
          let line = "", top: number | undefined;
          for (let index = 0; index < text.length; index += 1) {
            range.setStart(node, index); range.setEnd(node, index + 1);
            const rect = range.getClientRects()[0];
            if (text[index] === "\n") { line = ""; top = undefined; continue; }
            if (rect === undefined) continue;
            if (top !== undefined && Math.abs(rect.top - top) > 2) { lines += 1; if (line.trim().length < 20) short.push(line); line = ""; }
            top = rect.top; line += text[index];
          }
        }
      }
      const overflow = ["html", ".drawer", ".drawer-body", ".history-fields"].map((selector) => {
        const node = document.querySelector(selector)!;
        return { selector, scroll: node.scrollWidth, client: node.clientWidth };
      });
      const dockBox = document.querySelector(".thread-history-dock")!.getBoundingClientRect();
      const pres = [...document.querySelectorAll("[data-testid=history-state-field] pre")].map((pre) => ({
        overflowX: getComputedStyle(pre).overflowX, scrolls: pre.scrollWidth > pre.clientWidth, right: pre.getBoundingClientRect().right }));
      return { short, lines, overflow, dockWidth: dockBox.width, dockRight: dockBox.right, pres };
    });
  } finally { await tab.close(); }
}

describe("a saved point's state in Details at the dock and phone widths", () => {
  for (const [name, width, height, body] of [["1440 history dock", 1440, 900, dock], ["390 phone", 390, 844, phone]] as const) {
    it(`keeps at least 20 characters on every wrapped line and wraps nested JSON in place (${name})`, async () => {
      const seen = await measure(width, height, body);
      if (name.startsWith("1440")) expect(seen.dockWidth, "the dock at its narrowest").toBeLessThanOrEqual(310);
      expect(seen.short, `wrapped lines under 20 characters (of ${seen.lines})`).toEqual([]);
      for (const { selector, scroll, client } of seen.overflow) expect(scroll, `${selector} scrolls sideways`).toBeLessThanOrEqual(client);
      expect(seen.pres.length, "nested state reads as pretty JSON").toBeGreaterThan(0);
      for (const pre of seen.pres) {
        expect(pre.overflowX, "pretty JSON is not a scroll box of its own").toBe("visible");
        expect(pre.scrolls, "a long id line wraps inside the JSON box").toBe(false);
        expect(pre.right, "pretty JSON stays inside the pane").toBeLessThanOrEqual(seen.dockRight + 0.5);
      }
    }, 60_000);
  }

  for (const [name, width, height, body] of [["1440 history dock", 1440, 900, dock], ["390 phone", 390, 844, phone]] as const) {
    it(`shows a deep value after Show all whole, wrapped, with no scroll box of its own (${name})`, async () => {
      const seen = await measureOpen(width, height, body);
      expect(seen.count, "one JSON box per deep value").toBe(seen.texts);
      expect(seen.count).toBeGreaterThan(0);
      expect(seen.pageScroll, "the page scrolls sideways").toBeLessThanOrEqual(seen.pageClient);
      for (const box of seen.boxes) {
        expect([box.overflowX, box.overflowY], "an open JSON box does not scroll").toEqual(["visible", "visible"]);
        expect(box.scrollWidth, "every line of an open JSON box is in view").toBeLessThanOrEqual(box.clientWidth);
        expect(box.scrollHeight, "an open JSON box shows its whole value").toBeLessThanOrEqual(box.clientHeight + 1);
        expect(box.tabIndex, "an open JSON box is not a tab stop").toBe(-1);
        expect(box.name, "an open JSON box has a name").not.toBe("");
      }
    }, 60_000);
  }
});
