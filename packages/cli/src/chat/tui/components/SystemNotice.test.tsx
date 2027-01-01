/** The four forms of what Omega prints beside its answers, read back from a terminal screen. */
import type { ReactElement } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { TuiMessage } from "../types.js";
import { marginOf, surfaceEdge, surfaceWidth } from "../page.js";
import {
  cellsOf,
  faintIn,
  fillIn,
  isEdge,
  wordsIn,
  type Screen,
} from "./screen-cells.test-helper.js";

/** Where all words begin in a window of 120 columns, and the sentence beside the word of a trouble or a notice. */
const [EDGE, SENTENCE] = [marginOf(120), marginOf(120) + 11];
const at = (column: number, words: string): string => `${" ".repeat(column)}${words}`;

const savedForceColor = vi.hoisted(() => {
  // chalk looks once, when it is loaded, whether colours are wanted.
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});
const { Box, renderToString } = await import("ink");
const { MessageLine } = await import("./MessageLine.js");
const theme = await import("../theme.js");
const { TOKENS } = await import("../theme-tokens.js");

beforeAll(() => {
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});
afterEach(() => {
  theme.setAutoThemeBackground(undefined);
  theme.setTuiColourDepth("truecolor");
});
afterAll(() => vi.restoreAllMocks());

const drawn = (node: ReactElement, columns: number): Promise<Screen> =>
  cellsOf(
    renderToString(
      <Box flexDirection="column" width={columns}>
        {node}
      </Box>,
      { columns },
    ),
    columns,
  );
const notice = (id: string, text: string): TuiMessage => ({ id, role: "system", text });
type Half = "dark" | "light";
const PAGE = { dark: "#1e1e1e", light: "#ffffff" } as const;
function look(half: Half) {
  theme.setAutoThemeBackground(half, PAGE[half]);
  return theme.resolveTuiTheme("auto");
}
const show = (
  message: TuiMessage,
  columns = 120,
  half: Half = "dark",
  more: {
    readonly beginsOmega?: boolean;
    readonly saysWho?: boolean;
    readonly isLow?: boolean;
  } = {},
) =>
  drawn(<MessageLine theme={look(half)} message={message} columns={columns} {...more} />, columns);

/** Where the sentence begins behind `✗ Not sent`. */
const BEHIND_WORD = EDGE + "✗ Not sent  ".length;
/** The words of a row without the rail beside them. */
const unrailed = (row: Screen[number]): string => wordsIn(row).replace("▕", " ").trimEnd();

const NOT_SENT = notice(
  "sys-3",
  "Message failed: couldn't reach the AI provider. [TUI-TURN-001]\nFix: check your internet connection.\nYour message is back in the box.",
);

describe("what broke off", () => {
  it.each(["dark", "light"] as const)(
    "has one red word, the reason in the head, what is safe and the way on below, on %s",
    async (half) => {
      const screen = await show(NOT_SENT, 120, half);
      const head = screen.find((row) => wordsIn(row).includes("Not sent"))!;
      expect(wordsIn(head)).toBe(
        `${at(surfaceEdge(120), "▕")}  ✗ Not sent  Omega does not reach the service of your model`,
      );
      // The rail stands in the first column of the page, and the surface begins right behind it.
      expect(fillIn(head)).toEqual({
        from: surfaceEdge(120) + 1,
        to: surfaceEdge(120) + surfaceWidth(120),
        fill: theme.rolesOf(look(half)).surface,
      });
      const row = screen.indexOf(head);
      // One surface without a hole between its two edges.
      expect([isEdge(screen[row - 1]), isEdge(screen.at(-1))]).toEqual([true, true]);
      expect(new Set(screen.slice(row, -1).map((cells) => fillIn(cells)?.fill))).toEqual(
        new Set([theme.rolesOf(look(half)).surface]),
      );
      const body = screen
        .slice(row + 1, -1)
        .map(unrailed);
      expect(body).toEqual([
        at(BEHIND_WORD, "Your message is back in the box."),
        at(BEHIND_WORD, "Check your internet connection."),
        at(BEHIND_WORD, "Enter sends it again"),
      ]);
      const red = screen
        .flat()
        .filter(({ colour, sign }) => sign !== " " && colour === TOKENS.red[half].toLowerCase())
        .map(({ sign }) => sign)
        .join("");
      expect(red).toBe("▕✗Notsent▕▕▕");
      expect(faintIn(screen, PAGE[half])).toEqual([]);
    },
  );

  it.each([200, 100, 60, 40])(
    "is folded and never cut in a window of %i columns",
    async (columns) => {
      const long = notice(
        "sys-9",
        "Startup failed: no endpoint is selected for the requested provider. [TUI-STARTUP-002]\nFix: set OMEGA_MODEL_BASE_URL (with OMEGA_MODEL and OMEGA_MODEL_API_KEY), or choose another backend.",
      );
      const text = (await show(long, columns)).map(unrailed).join(" ").replace(/\s+/gu, " ");
      expect(text).toContain("Not started");
      expect(text).toContain("No endpoint is selected for the requested provider");
      expect(text).toContain("or choose another backend.");
      expect(text).not.toContain("…");
    },
  );

  it("has no empty rows inside, in a high window as in a low one", async () => {
    const high = await show(NOT_SENT),
      low = await show(NOT_SENT, 120, "dark", { isLow: true });
    expect(high.map(wordsIn)).toEqual(low.map(wordsIn));
    const inside = high.slice(high.findIndex((row) => isEdge(row)) + 1, -1);
    expect(inside.map(unrailed)).not.toContain("");
  });

  it("takes the parts as the chat says them, where it says them", async () => {
    const trouble = {
      head: "Cut off",
      what: "The line dropped before the answer was complete",
      safe: "What you read above is kept.",
      keys: ["Enter goes on", "Down shows more"],
    };
    const rows = (
      await show({
        ...notice("sys-5", "Message failed: one line for the saved chat."),
        trouble,
      } as TuiMessage)
    )
      .filter((row) => !isEdge(row))
      .map(unrailed)
      .filter((row) => row !== "");
    expect(rows).toEqual([
      at(EDGE, "✗ Cut off  The line dropped before the answer was complete"),
      at(SENTENCE, "What you read above is kept."),
      at(SENTENCE, "Enter goes on · Down shows more"),
    ]);
  });

  it("is three sentences where the chat is read aloud", async () => {
    const text = (await show(NOT_SENT, 200, "dark", { saysWho: true }))
      .map(wordsIn)
      .join(" ")
      .trim();
    expect(text).toMatch(
      /^Not sent\. Omega does not reach the service of your model\. Your message is back in the box\. /u,
    );
  });

  it("names a command that broke off in the same form", async () => {
    const rows = (
      await show(
        notice(
          "cmd-err-1",
          "/memory failed. [TUI-COMMAND-001]\nThe file is damaged.\nTry /memory again.",
        ),
      )
    )
      .filter((row) => !isEdge(row))
      .map(unrailed)
      .filter((row) => row !== "");
    expect(rows).toEqual([
      at(EDGE, "✗ Stopped  /memory failed"),
      at(SENTENCE, "The file is damaged."),
      at(SENTENCE, "Try /memory again."),
    ]);
  });
});

describe("a notice", () => {
  it("is one quiet sentence with a word in front, on the page", async () => {
    const screen = await show(
      notice("mcp-7", "database does not start. The job goes on without it."),
    );
    const row = screen.find((cells) => wordsIn(cells) !== "")!;
    expect(wordsIn(row)).toBe(
      at(EDGE, "Tools      database does not start. The job goes on without it."),
    );
    expect(row.every(({ fill }) => fill === undefined)).toBe(true);
    expect(row[EDGE]?.bold).toBe(true);
    expect(row[SENTENCE]).toMatchObject({ colour: TOKENS.soft.dark.toLowerCase(), bold: false });
  });

  it("goes on under its sentence, and stands beside the star of Omega", async () => {
    const screen = await show(
      notice(
        "mcp-7",
        "The server of the database does not start, so the job goes on without it and says so at the end.",
      ),
      60,
      "dark",
      { beginsOmega: true },
    );
    const rows = screen.map(wordsIn);
    const first = rows.findIndex((row) => row.includes("✦"));
    expect(rows[first]).toMatch(/^ ✦ Tools {6}The server/u);
    expect(rows[first + 1]).toMatch(/^ {14}\S/u);
  });

  it("without a word begins at the margin, and what one can type is blue", async () => {
    const row = (
      await show(notice("beside-1", "Another window has this chat open. /resume shows all chats."))
    ).find((cells) => wordsIn(cells) !== "")!;
    expect(wordsIn(row)).toBe(
      at(EDGE, "Another window has this chat open. /resume shows all chats."),
    );
    const blue = row
      .filter(({ colour }) => colour === TOKENS.blue.dark.toLowerCase())
      .map(({ sign }) => sign)
      .join("");
    expect(blue).toBe("/resume");
  });
});

describe("the answer of a command", () => {
  const PRIVACY = notice(
    "cmd-1",
    "What goes out, what stays here\n\nGoes to the model:\n  Anthropic      your messages, and what Omega reads to answer them\nStays on this computer:\n  Your chats     all of them, until you delete them with /delete",
  );

  it.each([200, 100, 60, 40])(
    "is a card with a title in a window of %i columns",
    async (columns) => {
      const screen = await show(PRIVACY, columns);
      const title = screen.find((row) => wordsIn(row).includes("What goes out"))!;
      expect(title.find(({ sign }) => sign === "W")?.bold).toBe(true);
      const edges = new Set(
        screen.flatMap((row) => {
          const fill = fillIn(row);
          return fill === undefined ? [] : [`${fill.from} ${fill.to}`];
        }),
      );
      expect(edges.size).toBe(1);
      expect(faintIn(screen, PAGE.dark)).toEqual([]);
      expect(screen.map(wordsIn).join(" ").replace(/\s+/gu, " ")).toContain(
        "all of them, until you delete them with /delete",
      );
    },
  );

  it("of one or two rows is a quiet row and no card", async () => {
    const screen = await show(notice("cmd-2", "Colours: Dracula, saved."));
    expect(screen.flat().every(({ fill }) => fill === undefined)).toBe(true);
    expect(wordsIn(screen.at(-1))).toBe(at(EDGE, "Colours: Dracula, saved."));
  });

  it("in JSON has no card, so that it can be copied whole", async () => {
    const screen = await show(notice("cmd-3", '{\n  "a": 1,\n  "b": 2\n}'));
    expect(screen.flat().every(({ fill }) => fill === undefined)).toBe(true);
  });
});

it("what a program printed stands on a surface as it is", async () => {
  const screen = await show(notice("sh-1", "a  b\n  c /tmp/x\n\nd"));
  expect(screen.map(wordsIn).filter((row) => row !== "")).toEqual([
    at(EDGE, "a  b"),
    at(EDGE, "  c /tmp/x"),
    at(EDGE, "d"),
  ]);
  expect(screen.flat().filter(({ colour }) => colour === TOKENS.blue.dark.toLowerCase())).toEqual(
    [],
  );
});

it("a tab in what was printed tears no hole into the surface", async () => {
  const screen = await show(notice("sh-4", "name\tsize\ncart.js\t180"));
  expect(screen.map(wordsIn).filter((row) => row !== "")).toEqual([
    at(EDGE, "name    size"),
    at(EDGE, "cart.js 180"),
  ]);
  expect(
    new Set(
      screen.flatMap((row) => {
        const fill = fillIn(row);
        return fill === undefined ? [] : [`${fill.from} ${fill.to}`];
      }),
    ).size,
  ).toBe(1);
});

it("the output of a typed command has no frame, and how it ended stands below it", async () => {
  const screen = await show(
    notice(
      "sh-2",
      "  ┌─ ! $ ls src\n  │ cart.js\n  │   tax.js\n  │ ↳ exit 0\n  └─\n  Omega sees this output with your next message.",
    ),
  );
  expect(screen.map(wordsIn).filter((row) => row !== "")).toEqual([
    at(EDGE, "cart.js"),
    at(EDGE, "  tax.js"),
    at(EDGE, "exit 0 · Omega sees this output with your next message."),
  ]);
  const failed = await show(notice("sh-3", "  ┌─ ! $ false\n  │ ↳ exit 2\n  └─"));
  const row = failed.find((cells) => wordsIn(cells) !== "")!;
  expect([wordsIn(row), row[EDGE]!.colour]).toEqual([
    at(EDGE, "exit 2"),
    TOKENS.red.dark.toLowerCase(),
  ]);
  expect(
    row
      .filter(({ colour }) => colour === TOKENS.red.dark.toLowerCase())
      .map(({ sign }) => sign)
      .join(""),
  ).toBe("exit 2");
});

it("a command between two backticks is blue, stays in one row and has no backticks", async () => {
  const rows = (
    await show(
      notice(
        "beside-2",
        "Start your model server there first, for Ollama that is `ollama serve` in another window.",
      ),
      60,
    )
  )
    .map(wordsIn)
    .filter((row) => row !== "");
  expect(rows.some((row) => row.includes("ollama serve"))).toBe(true);
  expect(rows.join("")).not.toContain("`");
});

it("the rows of an answer begin at one edge, a name is quiet and its value is not", async () => {
  const screen = await show(
    notice(
      "cmd-9",
      "model: Opus 5.6, effort high\n  folder: ~/shop, branch main\n  /vim off turns it off",
    ),
  );
  expect(screen.map(wordsIn).filter((row) => row !== "")).toEqual([
    at(EDGE, "model: Opus 5.6, effort high"),
    at(EDGE, "folder: ~/shop, branch main"),
    at(EDGE, "/vim off turns it off"),
  ]);
  const row = screen.find((cells) => wordsIn(cells).includes("folder"))!;
  expect([row[EDGE]!.colour, row[EDGE + 8]!.colour]).toEqual([
    TOKENS.soft.dark.toLowerCase(),
    TOKENS.text.dark.toLowerCase(),
  ]);
});

it("without colours the same words stand in the same columns", async () => {
  const plain = theme.resolveTuiTheme("plain");
  const screen = await drawn(<MessageLine theme={plain} message={NOT_SENT} columns={120} />, 120);
  expect(
    screen
      .map(wordsIn)
      .filter((row) => row !== "")
      .slice(0, 2),
  ).toEqual([
    at(EDGE, "✗ Not sent  Omega does not reach the service of your model"),
    at(BEHIND_WORD, "Your message is back in the box."),
  ]);
  expect(screen.flat().every(({ fill }) => fill === undefined)).toBe(true);
});
