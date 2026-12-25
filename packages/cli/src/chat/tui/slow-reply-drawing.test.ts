import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ChatPlanParseError, parseChatPlan } from "../../chat-plan.js";
import { renderInline } from "../../chat-render.js";
import { answerEvidence } from "./answer-evidence.js";
import { answerLinks } from "./answer-links.js";
import { messageHasReference } from "./components/MessageLine.js";
import { countFinalAnswerLabels } from "./live-controller.js";
import { estimateMarkdownRows } from "./live-viewport.js";
import { terminalDisplayWidth } from "./markdown-format.js";
import {
  assessNormalTurnContinuation,
  settleNormalTurnContinuation,
} from "./normal-turn-continuation.js";
import { spokenTextForReply } from "./speech-output.js";
import { splitStreamForRender } from "./stream-format.js";

const continues = (answer: string) => assessNormalTurnContinuation("fix the bug", answer);
const settles = (answer: string) =>
  settleNormalTurnContinuation({ answer, pass: 1, cap: 1, failed: false });

describe("the time to draw a reply grows with its length", () => {
  const cases: readonly (readonly [
    name: string,
    run: (text: string) => unknown,
    head: string,
    unit: string,
    tail: string,
  ])[] = [
    ["links in terminal text", (text) => renderInline(text, false), "see ", "[", " a](b end"],
    ["bold in terminal text", (text) => renderInline(text, false), "see ", "**x ", "end"],
    ["links in the row count", (text) => estimateMarkdownRows(text, 80, 80), "see ", "[", " end"],
    ["terminal links in the text width", terminalDisplayWidth, "see ", "\u001b]x", " end"],
    ["links in spoken text", (text) => spokenTextForReply(text), "see [a](b) ", "[", " end"],
    ["an open table row", splitStreamForRender, "| a |\n", "| ", "a"],
    [
      "code in the answer evidence",
      (text) => answerEvidence("hi", text, [], []),
      "Done.",
      "\n",
      "x",
    ],
    ["punctuation behind a web address", (text) => answerLinks(text), "https://a", ".", "x"],
    ["the /links hint for a path", messageHasReference, "see ", "a/", " end"],
    ["the /links hint for a file name", messageHasReference, "see ", "a-", " end"],
    ["final answer labels", countFinalAnswerLabels, "done.", "\n", "x"],
    [
      "the fence around a plan",
      (text) => {
        try {
          parseChatPlan(text, "goal");
        } catch {
          /* no plan */
        }
      },
      "```json",
      "\n",
      "x",
    ],
    ["unfinished steps", continues, "no", " ", "work x"],
    ["an open checkbox", continues, "Done.", "\n", "x"],
    ["a todo heading", continues, "todo", " ", "x"],
    ["a plan heading", continues, "plan", " ", "x"],
    ["numbered steps", continues, "Plan:\n1.", " ", "x"],
    ["blank numbered steps", continues, "Plan:\n1.", " \n", "x"],
    ["a goal marker", settles, "[[omega-goal-met]]\na", "\n", "x"],
    ["a goal marker with text behind it", settles, "a", "\n", "[[omega-goal-met]] x"],
  ];

  it.each(cases)("%s", (_name, run, head, unit, tail) => {
    const milliseconds = (length: number) => {
      const text = head + unit.repeat(length / unit.length) + tail;
      return Math.min(
        ...[1, 2, 3].map(() => {
          const started = performance.now();
          run(text);
          return performance.now() - started;
        }),
      );
    };
    const short = milliseconds(8_192);
    // Eight times the text: about eight times the work, where reading it again from every place takes 64.
    expect(milliseconds(65_536)).toBeLessThan(short * 20 + 20);
  });
});

describe("the answers for a reply stay the same", () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-reply-links-"));
  for (const file of [
    ".github/workflows/ci.yml",
    ".omega/settings.json",
    "docs/v1.2/guide.md",
    "src/app.test/foo.ts",
    "src/app.ts",
    "x.y",
    ".env.example",
  ]) {
    mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    writeFileSync(path.join(workspace, file), "");
  }
  afterAll(() => rmSync(workspace, { recursive: true, force: true }));
  const links = (text: string) => answerLinks(text, workspace).map(({ label }) => label);

  it("counts a final answer label whatever space stands before or inside it", () => {
    const count = (text: string) => countFinalAnswerLabels(text.toLowerCase());
    expect(count("FINAL\nANSWER: 999\nFINAL ANSWER: 20")).toBe(2);
    expect(count("FINAL ANSWER: 999\n\rFINAL ANSWER: 20")).toBe(2);
    expect(count("FINAL ANSWER\n: 42")).toBe(1);
    expect(count("FINAL ANSWER: 999\nFINAL\nFINAL ANSWER: 20")).toBe(2);
    expect(count("FINAL ANSWER: 999\n\nFinal answer\nFINAL ANSWER: 20")).toBe(2);
    expect(count("Final answer\nFINAL ANSWER: 20")).toBe(1);
    expect(count("The final answer: 20")).toBe(0);
  });

  it("lists files in dotted folders and web addresses in /links", () => {
    const files = [
      ".github/workflows/ci.yml",
      ".omega/settings.json",
      "docs/v1.2/guide.md",
      "src/app.test/foo.ts",
    ];
    expect(links(`${files.join(" ")} HTTPS://Example.com/Docs`)).toEqual([
      ...files,
      "HTTPS://Example.com/Docs",
    ]);
    expect(links("İşte belge: https://example.com/docs ve src/app.ts")).toEqual([
      "https://example.com/docs",
      "src/app.ts",
    ]);
    expect(links("İstanbul için bakınız https://example.com/a ve https://example.com/b")).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
    expect(links("x.y/")).toEqual(["x.y"]);
    expect(links(".env.example")).toEqual([]);
    expect(links('(see https://example.com/a?).] and "src/app.ts"')).toEqual([
      "https://example.com/a",
      "src/app.ts",
    ]);
    // A full path counts when the file is inside the workspace.
    expect(links(path.join(workspace, "src/app.ts"))).toEqual([path.join(workspace, "src/app.ts")]);
  });

  it("shows the /links hint for a file with any ending in a folder", () => {
    for (const file of [
      "src/main.go",
      "config/app.yaml",
      "src/lib.rs",
      "web/index.css",
      "docs/guide.html",
      "assets/logo.png",
      ".github/workflows/ci.yml",
      "app.ts",
      "my-notes-.md",
    ]) {
      expect([file, messageHasReference(`I changed ${file}.`)]).toEqual([file, true]);
    }
    for (const text of ["and/or", "a/~b.go", "a/.b", "main.go", "e.g. this", "x.mdx"]) {
      expect([text, messageHasReference(text)]).toEqual([text, false]);
    }
  });

  it("continues an open plan with blank lines or with the text under its numbers", () => {
    const open = { shouldContinue: true, reason: "open-plan" };
    for (const plan of [
      "Plan:\n\n1. Read the file\n\n2. Fix it",
      "Plan:\n1.\n   Read the file\n2.\n   Fix it",
      "Plan:\n\n1.\nRead the file\n\n2.\nFix it",
    ]) {
      expect(continues(plan)).toMatchObject(open);
      expect(settles(plan).receipt).toBe("stopped: cap reached, /continue to go on (1/1).");
    }
    expect(continues("Plan:\n1. Read the file")).toEqual({ shouldContinue: false });
    expect(continues("- [ ]\n  Fix it")).toMatchObject({
      shouldContinue: true,
      reason: "open-todo",
    });
    expect(continues("There is no \n unfinished work.")).toEqual({ shouldContinue: false });
  });

  it("removes a goal marker line and keeps the space around it", () => {
    expect(settles("# Title\n[[omega-goal-met]]\ntext").answer).toBe("# Title\n\ntext");
    expect(settles("a\r\nb\r\n[[omega-goal-open]]").answer).toBe("a\r\nb");
    expect(settles("a\n[[omega-goal-met]] b").answer).toBe("a\n[[omega-goal-met]] b");
  });

  // A long line takes another way through the text than a short one.
  it.each([
    ["short", ""],
    ["long", "word ".repeat(220)],
  ])("keeps inline markup in a %s line", (_length, front) => {
    const inline = (text: string) => renderInline(front + text, false).slice(front.length);
    expect(inline("*****")).toBe("*");
    expect(inline("_____")).toBe("_");
    expect(inline("**a\u2028b**")).toBe("**a\u2028b**");
    expect(inline("[[a](b) [](c) [d]( e)")).toBe("[a (b) [](c) [d]( e)");
    expect(spokenTextForReply(`${front}[](address) [a]() [b](c)`)).toBe(`${front}[](address) a b`);
    expect(
      terminalDisplayWidth(`${front}\u001b]8;;x\u0007ab\u001b]8;;\u001b\\ \u001b[1mc\u001b]d`),
    ).toBe(front.length + 6);
    const rows = (text: string) => estimateMarkdownRows(front + text, 20, 80);
    expect(rows("[[a](b) [](c) **d** *e* `f`")).toBe(rows("[a (b) [](c) d e f"));
  });

  it("finds a code block after every kind of line end", () => {
    for (const end of ["\n", "\r", "\r\n", "\u2028", "\u2029", "\n\n  "]) {
      expect(answerEvidence("hi", `text${end}\`\`\`ts`, [], [])).toContain(
        "Displayed code is a suggestion.",
      );
    }
    expect(answerEvidence("hi", "text ```ts", [], [])).toBe("");
  });

  it("keeps the letters behind json in a plan fence as part of the plan", () => {
    expect(() => parseChatPlan("```jsonc\n{}\n```", "goal")).toThrow(ChatPlanParseError);
    expect(() => parseChatPlan("```jsonc\n{}\n```", "goal")).toThrow("the plan JSON did not parse");
  });
});
