// Two requests of an Omega agent that differ never look the same: the page's own words are drawn with its own styles, once for
// each request of a pair, and the pictures are compared, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per
// run). A person decides from this picture, so a difference that is not in it is a fault. Long values stand whole in the page.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { CallLine, PendingRequests } from "@omega/studio-adapter-omega-agents/browser";
import type { Browser, Page } from "playwright";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { artifactsDir, e2eEngines, type EngineName, launchEngine, REPO } from "./harness.js";

interface Call {
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly [field: string]: unknown;
}
const write = (file: string, content = "x\n"): Call => ({
  toolName: "file_write",
  arguments: { path: file, content },
});
const edit = (oldText: string, newText: string): Call => ({
  toolName: "workspace_edit",
  arguments: { path: "out/a.md", oldText, newText },
});
const pay = (args: Readonly<Record<string, unknown>>, more: object = {}): Call => ({
  toolName: "pay",
  arguments: args,
  ...more,
});

const PAIRS: readonly (readonly [name: string, one: Call, other: Call])[] = [
  ["one or two spaces in a path", write("out/a b.txt"), write("out/a  b.txt")],
  ["a space at the end of a path", write("out/a.txt"), write("out/a.txt ")],
  ["a space or a tab in a path", write("out/a b.txt"), write("out/a\tb.txt")],
  ["a filler character in a path", write("out/a.txt"), write("out/a\u3164.txt")],
  ["a space or a no-break space in a path", write("out/a b.txt"), write("out/a\u00A0b.txt")],
  ["line ends of a new file", write("a.sh", "one\ntwo\n"), write("a.sh", "one\r\ntwo\r\n")],
  ["a line break at the end of a file", write("a.txt", "one"), write("a.txt", "one\n")],
  ["an empty file or a line break", write("a.txt", ""), write("a.txt", "\n")],
  ["line ends of an edit, or no change", edit("one\n", "one\n"), edit("one\r\n", "one\n")],
  [
    "spaces at a line's end in an edit",
    edit("one\ntwo", "one\ntwo"),
    edit("one\ntwo", "one  \ntwo"),
  ],
  ["the end of an edit's new text", edit("one\n", "one\n"), edit("one\n", "one")],
  ["a number or its text", pay({ euro: 5 }), pay({ euro: "5" })],
  ["no value or its text", pay({ only: null }), pay({ only: "null" })],
  ["yes or its text", pay({ only: true }), pay({ only: "true" })],
  ["a list or its text", pay({ only: [] }), pay({ only: "[]" })],
  ["an object or its text", pay({ only: { a: 1 } }), pay({ only: '{\n  "a": 1\n}' })],
  ["empty text or no argument", pay({ only: "" }), pay({})],
  [
    "a filler character in a list",
    pay({ to: ["a@example.com"] }),
    pay({ to: ["a@example.com\u3164"] }),
  ],
  [
    "a direction mark in a list",
    pay({ to: ["a@example.com"] }),
    pay({ to: ["a@example.com\u202E"] }),
  ],
  ["a text of lines or more arguments", pay({ to: "a", body: "b" }), pay({ to: "a\nbody\nb" })],
  [
    "two spaces in the reason",
    pay({}, { reason: "Pays money" }),
    pay({}, { reason: "Pays  money" }),
  ],
  ["a field beside the arguments", pay({}), pay({}, { limitEuro: 1000 })],
  [
    "the answers a question takes",
    pay({}, { ask: { question: "Which one?", schema: { enum: ["a", "b"] } } }),
    pay({}, { ask: { question: "Which one?", schema: { enum: ["a", "c"] } } }),
  ],
  [
    "a question of another form",
    pay({}),
    pay({}, { ask: { question: { text: "All?" }, schema: {} } }),
  ],
  ["an accent of its own in a path", write("out/caf\u00E9.txt"), write("out/cafe\u0301.txt")],
  ["another alphabet in a path", write("out/pay.txt"), write("out/p\u0430y.txt")],
  ["another alphabet in a name", pay({ to: "paypal" }), pay({ to: "p\u0430yp\u0430l" })],
  // Hebrew letters and a number: as a browser orders them, both show the number at the left.
  ["a number beside a path", write("\u05D0\u05D1 100"), write("100 \u05D0\u05D1")],
  ["a number beside a word", pay({ sum: "\u05D0\u05D1 100" }), pay({ sum: "100 \u05D0\u05D1" })],
  [
    "a number beside a word in a list",
    pay({ sum: ["\u05D0\u05D1 100"] }),
    pay({ sum: ["100 \u05D0\u05D1"] }),
  ],
  ["a space in a tool's name", pay({}), { ...pay({}), toolName: "pay " }],
  ["a space in an argument's name", pay({ to: "a" }), pay({ "to ": "a" })],
  [
    "the mode of a write",
    { toolName: "file_write", arguments: { path: "a", content: "x", mode: "append" } },
    { toolName: "file_write", arguments: { path: "a", content: "x", mode: "Append" } },
  ],
];

const app = path.join(REPO, "packages/studio-ui/dist/app");
const styles = () =>
  (readdirSync(app, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".css"))
    .map((name) => readFileSync(path.join(app, name), "utf8"))
    .join("\n");

describe.each(e2eEngines())("the words of a waiting request, in %s", (engine: EngineName) => {
  let browser: Browser;
  let page: Page;
  let css = "";
  beforeAll(async () => {
    css = styles();
    browser = await launchEngine(engine, process.env);
    page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  }, 60_000);
  afterAll(async () => browser?.close());

  const draw = (html: string) =>
    page.setContent(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style><body><main style="padding:16px">${html}</main></body>`,
    );
  const show = async (call: Call) => {
    const input = {
      sessionId: "omega-s1",
      agent: "main",
      requests: [{ callId: "c1", reason: "Writing changes a workspace file", ...call }],
    };
    await draw(renderToStaticMarkup(createElement(PendingRequests, { input })));
  };
  const picture = async (call: Call) => {
    await show(call);
    return (await page.locator("main").screenshot()).toString("base64");
  };
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

  it("differ for every two requests that differ", async () => {
    const same: string[] = [];
    for (const [name, one, other] of PAIRS)
      if ((await picture(one)) === (await picture(other))) same.push(name);
    expect(same).toEqual([]);
    // The comparison itself: one request drawn twice is one picture.
    expect(await picture(PAIRS[0]![1])).toBe(await picture(PAIRS[0]![1]));
  }, 120_000);

  it("hold a long value to its end, and stay inside the window", async () => {
    const lines = Array.from({ length: 4_000 }, (_, at) => `line ${at + 1} of it`);
    for (const call of [
      write("out/long.txt", [...lines, "THE-END"].join("\n")),
      write("out/one.txt", `${"a".repeat(100_000)}THE-END`),
      write(`${"d/".repeat(1_000)}THE-END.txt`),
      pay({ a: { b: { c: { d: { e: [1, { f: "THE-END" }] } } } } }),
    ]) {
      await show(call);
      const words = page.getByTestId("omega-agent-request");
      expect(await words.innerText()).toContain("THE-END");
      expect(await wide()).toBe(false);
    }
    await show(write("out/long.txt", lines.join("\n")));
    await page.screenshot({ path: path.join(artifactsDir(), `approval-words-long-${engine}.png`) });
    const box = page.getByTestId("omega-agent-change");
    expect(await box.locator('[data-kind="added"]').count()).toBe(lines.length);
    expect(await page.getByTestId("omega-agent-long").innerText()).toContain("4000 lines");
  }, 120_000);

  it("stand beside each checkbox of several calls, one on a line, and differ there too", async () => {
    // As the decision draws them (interrupts/DecisionForms.tsx).
    const boxes = async (...calls: Call[]) => {
      await draw(
        renderToStaticMarkup(
          createElement(
            "fieldset",
            { className: "decision-calls" },
            calls.map((call, at) =>
              createElement(
                "label",
                { key: at, className: "decision-call" },
                createElement("input", { type: "checkbox", defaultChecked: true }),
                createElement(CallLine, { call, at, count: calls.length }),
              ),
            ),
          ),
        ),
      );
      return (await page.locator("main").screenshot()).toString("base64");
    };
    const other = pay({ to: "Berg" });
    const same: string[] = [];
    for (const [name, one, two] of [
      ["a direction mark", pay({ sum: "1000 euro" }), pay({ sum: "\u202E0001 euro" })],
      ["a number or its text", pay({ euro: 5 }), pay({ euro: "5" })],
      ["spaces in a path", write("out/a b.txt"), write("out/a  b.txt")],
      ["a tool's name", pay({}), { ...pay({}), toolName: "pay\u3164" }],
      ["a tool of another alphabet", pay({}), { ...pay({}), toolName: "p\u0430y" }],
    ] as const)
      if ((await boxes(one, other)) === (await boxes(two, other))) same.push(name);
    expect(same).toEqual([]);
    for (const width of [1100, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await boxes(write(`${"d/".repeat(200)}a.txt`), pay({ body: "long ".repeat(400) }), other);
      const places = await page
        .locator(".decision-call")
        .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect()));
      expect(places).toHaveLength(3);
      for (const [at, place] of places.entries())
        if (at > 0) expect(place.top).toBeGreaterThanOrEqual(places[at - 1]!.bottom);
      expect(await wide()).toBe(false);
      await page.screenshot({
        path: path.join(artifactsDir(), `approval-boxes-${width}-${engine}.png`),
      });
    }
    await page.setViewportSize({ width: 1100, height: 900 });
  }, 120_000);
});
