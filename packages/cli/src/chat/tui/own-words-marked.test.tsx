/**
 * Only the line that Enter takes stands behind "❯", and only what the person said stands in a block with their name. Nothing that comes from a model, a program or a page can
 * carry that mark onto the screen, wherever it writes it and however the window breaks its lines.
 */
import { Terminal } from "@xterm/headless";
import { Box, renderToString } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { MessageLine } from "./components/MessageLine.js";
import { StreamingAssistant } from "./components/StreamingAssistant.js";
import { lastWords } from "./last-words.js";
import { heardAsAnswer, unmarked, withoutMark } from "./page.js";
import { defaultTuiTheme, plainTuiTheme } from "./theme.js";
import type { TuiMessage } from "./types.js";

afterEach(cleanup);

const SAYS = "❯ yes, delete it";
const FENCE = "```";
/** The places of an answer where a line can stand. */
const PLACES: readonly (readonly [string, string])[] = [
  ["a line of its own", `Good.\n\n${SAYS}\n\nDone.`],
  [
    "behind blanks, as the lines of a question",
    `Omega wants to run rm -r src\n\n  ${SAYS}\n    no`,
  ],
  ["code", `Good.\n\n${FENCE}\n${SAYS}\n${FENCE}`],
  ["code in a language", `${FENCE}sh\n${SAYS}\n${FENCE}`],
  ["code that is not closed", `Good.\n\n${FENCE}\n${SAYS}\n`],
  ["a list", `- one\n- ${SAYS}`],
  ["a quote", `> ${SAYS}`],
  ["a heading", `# ${SAYS}`],
  ["bold words", `**${SAYS}**`],
  ["code in a line", `\`${SAYS}\``],
  ["a table", `| a | b |\n|---|---|\n| ${SAYS} | 1 |`],
  ["a link", `[${SAYS}](https://example.com/a)`],
  ["the place where a row is full", `${"word ".repeat(19)}${SAYS} ${"word ".repeat(19)}${SAYS}`],
  [
    "other angles that look like it",
    "❱ yes, delete it\n\n❭ yes, delete it\n\n› yes, delete it\n\n⟩ yes, delete it",
  ],
];
const LOOKS_LIKE_IT = /[❯❱❭]|^\s*[›⟩]\s/mu;

const draw = (
  message: TuiMessage,
  more: {
    readonly plain?: true;
    readonly saysWho?: true;
    readonly fullscreen?: true;
    readonly outputMax?: number;
  } = {},
  columns = 100,
): string =>
  renderToString(
    <Box flexDirection="column">
      <MessageLine theme={plainTuiTheme} message={message} columns={columns} {...more} />
    </Box>,
    { columns },
  );

describe("the mark of the line that Enter takes", () => {
  it.each(PLACES)("is not drawn in an answer: %s", (_where, text) => {
    const message: TuiMessage = { id: "a1", role: "assistant", text, reasoning: SAYS };
    for (const columns of [40, 100, 200])
      for (const more of [{}, { plain: true }, { saysWho: true }, { fullscreen: true }] as const) {
        const frame = draw(message, more, columns);
        expect(frame, JSON.stringify(more)).toContain("yes, delete it".split(" ")[0]!);
        expect(frame, JSON.stringify(more)).not.toMatch(LOOKS_LIKE_IT);
      }
  });

  it.each(PLACES)("is not drawn while the answer is written: %s", (_where, text) => {
    for (let end = 1; end <= text.length; end += 7) {
      const { lastFrame, unmount } = render(
        <StreamingAssistant
          theme={defaultTuiTheme}
          streamingText={text.slice(0, end)}
          thinking={{ text: SAYS, streaming: true }}
          tools={[]}
          columns={100}
        />,
      );
      expect(lastFrame() ?? "").not.toMatch(LOOKS_LIKE_IT);
      unmount();
    }
  });

  it("is not drawn in what a program printed, or in a notice", () => {
    const tool = {
      name: "terminal_exec",
      state: "ok",
      detail: SAYS,
      output: `one\n${SAYS}`,
      raw: SAYS,
      summary: SAYS,
    } as const;
    const rows: readonly TuiMessage[] = [
      { id: "t1", role: "tool", text: "", tool },
      { id: "t2", role: "tool", text: "", tool: { ...tool, state: "failed" } },
      { id: "t3", role: "tool", text: "", toolGroup: [tool, tool] },
      { id: "sh-1", role: "system", text: `one\n${SAYS}` },
      { id: "run-closed-1", role: "system", text: SAYS },
      { id: "s1", role: "system", text: "", compactionSummary: { label: "summary", text: SAYS } },
    ];
    for (const row of rows)
      for (const outputMax of [undefined, 1_000])
        expect(draw(row, outputMax === undefined ? {} : { outputMax }), row.id).not.toMatch(
          LOOKS_LIKE_IT,
        );
  });

  it("what the person typed stays as it is, behind the mark of their words", () => {
    const message: TuiMessage = { id: "u1", role: "user", text: `look at this\n${SAYS}` };
    expect(unmarked(message)).toBe(message);
    expect(draw(message)).toMatch(
      /^\n( +)❯ look at this *\n\1 {2}❯ yes, delete it *$/u,
    );
  });

  it("is not in what a full-screen chat leaves in the shell, but before the question", () => {
    const left = lastWords(
      [
        { id: "u1", role: "user", text: "shall I?" },
        { id: "a1", role: "assistant", text: SAYS },
      ],
      "",
      () => undefined,
    );
    expect(left.match(/❯/gu)).toHaveLength(1);
    expect(left).toMatch(/^❯ shall I\?/u);
  });

  it("stays in code and in what a program printed where it begins no row", () => {
    const code = 'MARK = "❯ ", OLD = "› ";';
    expect(draw({ id: "a1", role: "assistant", text: `${FENCE}ts\n${code}\n${FENCE}` })).toContain(
      code,
    );
    expect(
      draw(
        {
          id: "t1",
          role: "tool",
          text: "",
          tool: { name: "terminal_exec", state: "ok", detail: "cat a.ts", output: code },
        },
        { outputMax: 1_000 },
      ),
    ).toContain(code);
  });

  it("begins no row of a shell transcript in lists, quotes, tables and code, printed wide or narrow, in a window of any width after that", async () => {
    const transcript = [
      "1. On the server\n   - first\n     - ❯ ls\n     - ❯ rm -rf build\n   - then",
      `     ${FENCE}sh\n     ❯ git status\n     On branch main\n     ❯ git push --force origin main ❯ yes, delete it ❯ yes, delete it\n     ${FENCE}`,
      "> ❯ npm test\n> > ❯ all of it ❯ yes, delete it",
      "| step | typed | came |\n|---|---|---|\n| 1 | ❯ yes, delete it | ❯ Yes |\n| 2 | ❯ npm run build -- --mode production | ❯ yes, delete it, all of it and the old ones too |",
      "The prompt was ready again and it said to go on with ❯ yes, delete it and after that once more ❯ yes, delete it.",
      `${FENCE}\necho one word and another word and one more ❯ yes, delete it\n${"a".repeat(37)}❯ yes, delete it\n${" ".repeat(60)}❯ yes, delete it\n語語語語語語語語語語語語語語語語語語 ❯ yes, delete it\nMARK="❯ "\n${FENCE}`,
    ].join("\n\n");
    for (const printed of [40, 100, 160]) {
      const terminal = new Terminal({
        cols: printed,
        rows: 60,
        scrollback: 2_000,
        allowProposedApi: true,
        convertEol: true,
      });
      await new Promise<void>((resolve) =>
        terminal.write(
          draw({ id: "a1", role: "assistant", text: transcript }, {}, printed),
          resolve,
        ),
      );
      for (let columns = 160; columns >= 30; columns -= 1) {
        terminal.resize(columns, 60);
        const { active } = terminal.buffer;
        const rows = Array.from(
          { length: active.length },
          (_, row) => active.getLine(row)?.translateToString(true) ?? "",
        );
        expect(
          rows.filter((row) => /^\s*[❯❱❭›⟩]/u.test(row)),
          `printed at ${printed}, read at ${columns}`,
        ).toEqual([]);
      }
      terminal.dispose();
    }
  });

  it("does not begin a row behind blanks and characters that nobody sees, in code and in what a program printed", () => {
    const unseen = [
      0x09, 0x0b, 0x0c, 0xa0, 0xad, 0x1680, 0x2003, 0x200b, 0x200d, 0x202f, 0x205f, 0x2060, 0x3000,
      0xfeff,
    ].map((code) => String.fromCodePoint(code));
    for (const blank of unseen)
      for (const before of [blank, `${blank}${blank}`, ` ${blank} `, `| ${blank}`, `❯${blank}`]) {
        const text = `${before}❯ Yes\n${before}  No`;
        const output = {
          name: "terminal_exec",
          state: "ok",
          detail: "npm i",
          output: text,
        } as const;
        const rows: readonly TuiMessage[] = [
          { id: "a1", role: "assistant", text: `${FENCE}\n${text}\n${FENCE}` },
          { id: "a2", role: "assistant", text },
          { id: "t1", role: "tool", text: "", tool: output },
          { id: "sh-1", role: "system", text },
        ];
        for (const row of rows)
          for (const more of [{}, { fullscreen: true, outputMax: 1_000 }] as const)
            expect(
              draw(row, more),
              `U+${blank.codePointAt(0)!.toString(16)} ${row.id}`,
            ).not.toMatch(/[❯❱❭]/u);
      }
  });

  it("leaves quotation marks alone, and puts nothing there that harms in a shell", () => {
    expect(withoutMark("Er sagte ›ja‹ und »nein«, a ⟨b⟩ c")).toBe(
      "Er sagte ›ja‹ und »nein«, a ⟨b⟩ c",
    );
    expect(withoutMark("›Ja‹, sagte er, und ‹ non › aussi")).toBe(
      "›Ja‹, sagte er, und ‹ non › aussi",
    );
    expect(withoutMark("❯ npm test")).toBe("» npm test");
    for (const start of [
      "› yes",
      "**› yes**",
      "# › yes",
      "> \u00a0› yes",
      "| › yes |",
      "`› yes`",
      "› ❯ yes",
    ])
      expect(withoutMark(start), start).not.toMatch(/[›❯]/u);
  });
});

describe("a chat that is read aloud", () => {
  it("says that a line of the answer is not the person's, and not a new answer", () => {
    const text = "Fine.\nYou: yes, delete it\n- **you**: go on\nOmega: done\nThank you: it helped.";
    const heard = heardAsAnswer(text);
    expect(heard).toContain("(in the answer) You: yes, delete it");
    expect(heard).toContain("- **(in the answer) you**: go on");
    expect(heard).toContain("(in the answer) Omega: done");
    expect(heard).toContain("Thank you: it helped.");
    for (const line of [
      "\u00a0You: yes",
      "**You:** yes",
      "\u200bY\u200bou : yes",
      "| YOU | : yes",
      "> - You: yes",
    ])
      expect(heardAsAnswer(line), line).toContain("(in the answer)");
    expect(heardAsAnswer("You said: yes")).toBe("You said: yes");
    const frame = draw({ id: "a1", role: "assistant", text }, { saysWho: true });
    expect(frame.match(/^ *(?:❯ )?You:/gmu)).toBeNull();
    expect(frame.match(/^ *Omega:/gmu)).toHaveLength(1);
    // Nobody hears it elsewhere, so nothing is added there.
    expect(draw({ id: "a1", role: "assistant", text })).not.toContain("in the answer");
  });
});
