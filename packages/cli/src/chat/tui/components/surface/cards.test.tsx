/** The cards that every screen is made of: what each one promises to the screens that hand it their words. */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ListItem } from "./ListRows.js";

const savedForceColor = vi.hoisted(() => {
  // chalk looks once, when it is loaded, whether colours are wanted.
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});
const { forgetLook, lookIn, MODES, screenOf, wordsOf } = await import("./screen.test-helper.js");
const { Text } = await import("ink");
const {
  AskCard,
  foldKeys,
  justDone,
  KeyCard,
  keysOf,
  ListCard,
  MarkedRow,
  Notice,
  NowCard,
  PageCard,
  Row,
  Surface,
  WaysCard,
  WaysClosed,
  WriteBox,
  roomToWrite,
} = await import("./index.js");
const { Answers } = await import("./QuestionCard.js");
const { ChoiceRow } = await import("./ChoiceRow.js");
const { foldWords } = await import("./fold.js");
const { asWords } = await import("./Words.js");
const { foundIn, thingsInView } = await import("./ListRows.js");
const { rolesOf } = await import("../../theme.js");
const { insideMargins, sizesOf, surfaceEdge, surfacePad } = await import("../../page.js");

beforeAll(() => {
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});
afterEach(forgetLook);

const things = (count: number, more: Partial<ListItem> = {}): readonly ListItem[] =>
  Array.from({ length: count }, (_, at) => ({
    name: `thing ${at + 1}`,
    words: "what it does",
    about:
      at % 2 === 0
        ? "One sentence about it, long enough for two rows of a narrow window."
        : undefined,
    ...more,
  }));
const texts = async (
  node: Parameters<typeof screenOf>[0],
  columns: number,
): Promise<readonly string[]> => (await screenOf(node, columns)).map(wordsOf);

describe("a list", () => {
  it("is never higher than its room, always shows the marked thing, and says which ones one sees", async () => {
    for (const mode of ["dark", "none"] as const)
      for (const [columns, rows] of [
        [120, 40],
        [60, 20],
        [40, 24],
      ] as const)
        for (const room of [9, 12, 18, 40])
          for (const marked of [0, 7, 19]) {
            const drawn = await texts(
              <ListCard
                theme={lookIn(mode)}
                columns={columns}
                rows={rows}
                title="Things"
                items={things(20)}
                marked={marked}
                room={room}
              />,
              columns,
            );
            const where = `${mode} ${columns}x${rows} room ${room} mark ${marked}`;
            expect(drawn.length, where).toBeLessThanOrEqual(room);
            expect(drawn.join("\n"), where).toMatch(new RegExp(`❯ thing ${marked + 1}\\b`, "u"));
            const [, from, to] = / (\d+) to (\d+) of 20/u.exec(drawn.join("\n")) ?? [];
            const seen = drawn.flatMap((row) => /thing (\d+)/u.exec(row)?.[1] ?? []).map(Number);
            if (seen.length === 20) expect(from, where).toBeUndefined();
            else expect([Number(from), Number(to)], where).toEqual([seen[0], seen.at(-1)]);
          }
  }, 60_000);

  it("no column moves while one searches, and the letters stand out where they are", async () => {
    const theme = lookIn("dark");
    const all: readonly ListItem[] = ["/model", "/diff", "/remember-this"].map((name) => ({
      name,
      words: "Choose it",
    }));
    const at = async (items: readonly ListItem[], find: string) => {
      const screen = await screenOf(
        <ListCard
          theme={theme}
          columns={120}
          rows={40}
          title="Commands"
          items={items}
          marked={undefined}
          names={18}
          find={find}
        />,
        120,
      );
      return {
        column: wordsOf(screen[3]).indexOf("Choose it"),
        bold: screen[3]!
          .filter(({ bold }) => bold)
          .map(({ sign }) => sign)
          .join(""),
      };
    };
    expect(await at(all, "")).toEqual({ column: 4 + 18, bold: "" });
    expect(await at(all.slice(0, 1), "/mo")).toEqual({ column: 4 + 18, bold: "mo" });
    expect(foundIn("İstanbul", "stan")).toBe("İstanbul"); // small it is one letter longer: a mark at the wrong place would be worse
    expect(
      asWords(foundIn([{ text: "/mo", tone: "omega" }, "del"], "od")).map(({ text, bold }) => [
        text,
        bold,
      ]),
    ).toEqual([
      ["/m", undefined],
      ["o", true],
      ["d", true],
      ["el", undefined],
    ]);
  });

  it("the rows move only when the mark would leave them", () => {
    const seen = (heights: readonly number[], marked: number, room: number, first: number) =>
      thingsInView(heights.length, (at) => heights[at]!, marked, room, first);
    const one = Array.from({ length: 20 }, () => 1);
    expect(seen(one, 0, 5, 0)).toEqual([0, 5]);
    expect(seen(one, 4, 5, 0)).toEqual([0, 5]);
    expect(seen(one, 5, 5, 0)).toEqual([1, 6]);
    expect(seen(one, 3, 5, 1)).toEqual([1, 6]);
    expect(seen(one, 0, 5, 1)).toEqual([0, 5]);
    expect(seen(one, 19, 5, 0)).toEqual([15, 20]);
    expect(seen(one, 0, 30, 0)).toEqual([0, 20]);
    expect(seen([1, 3, 1, 1], 1, 3, 0)).toEqual([1, 2]);
    expect(seen([9], 0, 3, 0)).toEqual([0, 1]);
    expect(seen([], 0, 3, 0)).toEqual([0, 0]);
    // Of 10,000 things only the ones around the mark are looked at.
    const asked = new Set<number>();
    thingsInView(
      10_000,
      (at) => {
        asked.add(at);
        return 1;
      },
      9_000,
      20,
      0,
    );
    expect(asked.size).toBeLessThan(30);
  });

  it("the one list under Down has one title and one row of keys, and says what the next Esc does while Omega works", async () => {
    const theme = lookIn("dark");
    const items: readonly ListItem[] = [
      {
        state: "Needs you",
        group: "Needs you",
        name: "Which country first?",
        value: "agent tax",
        right: "1m ago",
      },
      { group: "This chat", name: "Model", value: "Opus 5.6" },
    ];
    const still = await screenOf(
      <NowCard theme={theme} columns={120} rows={40} items={items} marked={1} />,
      120,
    );
    const rows = still
      .map(wordsOf)
      .filter((row) => /\w/u.test(row))
      .map((row) => row.trim().replace(/ {2,}/gu, " | "));
    expect(rows).toEqual([
      "What you can do now",
      "Needs you | Which country first? | agent tax | 1m ago",
      "❯ This chat | Model | Opus 5.6",
      "Up and Down move · Enter chooses · Esc back",
    ]);
    const asks = still.find((row) => wordsOf(row).includes("Needs you"))!;
    expect(asks[8]).toMatchObject({ colour: rolesOf(theme).waits, bold: true });
    // The word of the group stays quiet, also on the marked row.
    const model = still.find((row) => wordsOf(row).includes("This chat"))!;
    expect([model[8]!.bold, model[19]!.bold]).toEqual([false, true]);
    expect(
      (
        await texts(
          <NowCard theme={theme} columns={120} rows={40} items={items} marked={1} isWorking />,
          120,
        )
      ).join("\n"),
    ).toContain("Esc back · Esc again: stop");
  });
});

describe("a question", () => {
  const card = (
    marked: number,
    more: { readonly isReady?: boolean; readonly typed?: string } = {},
  ) => (
    <AskCard
      theme={lookIn("dark")}
      columns={120}
      rows={40}
      title="May I?"
      answers={["Yes", "No"]}
      marked={marked}
      keys={keysOf({ enter: "answers", esc: "denies", isPermission: true })}
      {...more}
    />
  );
  /** The rows with a sign before their words. */
  const beside = async (node: Parameters<typeof screenOf>[0]): Promise<readonly string[]> =>
    (await screenOf(node, 120)).map((row) => wordsOf(row).trim()).filter((row) => /^[✦❯]/u.test(row));

  it("the star asks beside its title, and ❯ is beside the marked answer alone and nowhere while none is marked", async () => {
    expect(await beside(card(0))).toEqual(["✦ May I?", "❯ Yes"]);
    expect(await beside(card(1))).toEqual(["✦ May I?", "❯ No"]);
    expect(await beside(card(1, { isReady: false }))).toEqual(["✦ May I?"]);
    expect(await beside(card(1, { typed: "why?" }))).toEqual(["✦ May I?"]);
  });

  it("gives up its empty rows only where the window has none to give, and what an answer means stands beside it as long as it has room", async () => {
    const theme = lookIn("dark");
    const node = (columns: number, rows: number) => (
      <AskCard
        theme={theme}
        columns={columns}
        rows={rows}
        title="Where?"
        why={["It is for the coupons."]}
        answers={[{ words: "SQLite", more: "one small file, nothing to set up" }, "Postgres"]}
        marked={0}
        instead="Or write your own answer."
      />
    );
    const shape = async (columns: number, rows: number) =>
      (await texts(node(columns, rows), columns))
        .slice(1, -1)
        .map((row) =>
          row.trim() === "" ? "" : row.trim().replace(/^✦ */u, "").replace(/ {2,}/gu, " | "),
        );
    expect(await shape(60, 24)).toEqual([
      "Where?",
      "It is for the coupons.",
      "",
      "❯ SQLite | one small file, nothing to set up",
      "Postgres",
      "",
      "Or write your own answer.",
      "Up and Down move · Enter answers · Esc: no",
    ]);
    expect(await shape(60, 12)).toEqual([
      "Where?",
      "It is for the coupons.",
      "❯ SQLite | one small file, nothing to set up",
      "Postgres",
      "Or write your own answer.",
      "Up and Down move · Enter answers · Esc: no",
    ]);
    expect((await shape(40, 24)).slice(3, 6)).toEqual([
      "❯ SQLite",
      "one small file, nothing to set up",
      "Postgres",
    ]);
  });

  it("a state on the marked row is still bold without any colour", async () => {
    const items: readonly ListItem[] = [{ state: "Needs you", name: "Which country first?" }];
    const row = (
      await screenOf(
        <NowCard theme={lookIn("none")} columns={80} rows={40} items={items} marked={0} />,
        80,
      )
    ).find((one) => wordsOf(one).includes("Needs you"))!;
    expect(
      row
        .filter(({ bold, sign }) => bold && sign.trim() !== "")
        .map(({ sign }) => sign)
        .join(""),
    ).toBe("❯NeedsyouWhichcountryfirst?");
  });

  it("the same for answers that a card draws itself", async () => {
    const theme = lookIn("dark");
    const answers = (marked: number, hasKeys = true) => (
      <Answers theme={theme}>
        {["Yes", "No"].map((words, at) => (
          <ChoiceRow
            key={words}
            theme={theme}
            columns={120}
            rows={[words]}
            isMarked={at === marked}
            hasKeys={hasKeys}
          />
        ))}
      </Answers>
    );
    expect(await beside(answers(0))).toEqual(["❯ Yes"]);
    expect(await beside(answers(1))).toEqual(["❯ No"]);
    expect(await beside(<MarkedRow theme={theme} columns={120} words="an answer" />)).toEqual(["❯ an answer"]);
    expect(await beside(<MarkedRow theme={theme} columns={120} words="an answer" isMarked={false} />)).toEqual([]);
  });

  it("while no key counts the names of the keys are as quiet as the rest", async () => {
    const theme = lookIn("dark");
    const keys = async (isReady: boolean) => {
      const row = (await screenOf(card(1, { isReady }), 120)).find((one) =>
        wordsOf(one).includes("Enter answers"),
      )!;
      return new Set(row.filter(({ sign }) => sign.trim() !== "").map(({ colour }) => colour));
    };
    expect(await keys(false)).toEqual(new Set([rolesOf(theme).muted]));
    expect(await keys(true)).toEqual(new Set([rolesOf(theme).text, rolesOf(theme).dim]));
  });
});

describe("a page", () => {
  it("is never higher than its room: of what a program printed the newest lines stay, whole", async () => {
    const lines = Array.from(
      { length: 30 },
      (_, at) => `line ${at + 1} of what the server printed`,
    );
    for (const [columns, rows] of [
      [120, 40],
      [60, 20],
      [40, 24],
    ] as const)
      for (const room of [12, 16, 24]) {
        const drawn = await texts(
          <PageCard
            theme={lookIn("dark")}
            columns={columns}
            rows={rows}
            room={room}
            title="node server.mjs"
            facts={[{ name: "It says", lines }]}
            ways={[{ name: "Watch it" }, { name: "Stop it" }]}
            marked={0}
          />,
          columns,
        );
        expect(drawn.length, `${columns} ${room}`).toBeLessThanOrEqual(room);
        expect(drawn.join("\n")).toMatch(/line 30/u);
        expect(drawn.find((row) => row.includes("It says"))).toMatch(/It says +line \d+/u);
      }
  });

  it("without anything to choose it names only the way back", async () => {
    const drawn = await texts(
      <PageCard
        theme={lookIn("dark")}
        columns={120}
        rows={40}
        title="This chat"
        facts={[{ name: "Model", value: "Opus 5.6" }]}
      />,
      120,
    );
    expect(drawn.map((row) => row.trim()).filter((row) => /\w/u.test(row))).toEqual([
      "This chat",
      "Model      Opus 5.6",
      "Esc back",
    ]);
  });
});

describe("trouble", () => {
  it("only its first words are red, only its star is amber, and the first way is marked", async () => {
    const theme = lookIn("dark");
    const screen = await screenOf(
      <WaysCard
        theme={theme}
        columns={120}
        rows={40}
        word="No answer"
        what="Anthropic had a fault of its own"
        safe={["Your message is kept."]}
        ways={[{ name: "Send it again" }, { name: "Change it" }]}
        marked={0}
      />,
      120,
    );
    const { bad, waits } = rolesOf(theme);
    const inColour = (colour: string) =>
      screen
        .flat()
        .filter((cell) => cell.colour === colour && cell.sign.trim() !== "")
        .map(({ sign }) => sign)
        .join("");
    expect([inColour(bad), inColour(waits)]).toEqual(["Noanswer", "✦"]);
    expect(screen.map(wordsOf).filter((row) => row.includes("❯"))).toEqual([
      expect.stringMatching(/❯ Send it again$/u),
    ]);
    const closed = await screenOf(
      <WaysClosed
        theme={theme}
        columns={120}
        word="No answer"
        what="Anthropic had a fault of its own"
        down="send it again"
      />,
      120,
    );
    expect(closed.flat().every(({ fill }) => fill === undefined)).toBe(true);
    expect(closed.map(wordsOf).map((row) => row.trim())).toEqual([
      "No answer  Anthropic had a fault of its own",
      "Down: send it again",
    ]);
  });
});

describe("a notice", () => {
  it("has its name in the column of the words and its sentence in the one of the things; bold words that begin a sentence leave no gap", async () => {
    const theme = lookIn("dark");
    const at = surfaceEdge(120) + surfacePad(120);
    const [named] = await texts(
      <Notice theme={theme} columns={120} name="Model" text="Sonnet 5.6 answers from now on." />,
      120,
    );
    expect([named!.indexOf("Model"), named!.indexOf("Sonnet")]).toEqual([at, at + 11]);
    const [row] = await screenOf(
      <Notice theme={theme} columns={120} begins="Undone." text="5 files are as they were." />,
      120,
    );
    expect(wordsOf(row).trim()).toBe("Undone. 5 files are as they were.");
    expect(
      row!
        .filter(({ bold }) => bold)
        .map(({ sign }) => sign)
        .join(""),
    ).toBe("Undone.");
  });
});

describe("the message box", () => {
  it("whoever breaks the words has the room that the box gives them, in every window and with every kind of colour", async () => {
    for (const mode of MODES)
      for (const columns of [140, 100, 99, 80, 60, 40, 39, 30]) {
        const theme = lookIn(mode);
        const room = roomToWrite(columns);
        const drawn = await texts(
          <WriteBox theme={theme} columns={columns}>
            <Text wrap="truncate-end">{"x".repeat(room)}</Text>
          </WriteBox>,
          columns,
        );
        expect(drawn.join("\n").match(/x/gu), `${mode} ${columns}`).toHaveLength(room);
        expect(drawn.join("\n"), `${mode} ${columns}`).not.toContain("…");
        expect(drawn, `${mode} ${columns}`).toHaveLength(3);
      }
  });

  it("its hairlines and ❯ have the colour of the level, and are quiet while something else has the keys", async () => {
    const theme = lookIn("dark");
    const { accent, waits, good, bad, rest } = rolesOf(theme);
    const colours = async (mode: string | undefined, hasKeys = true) => {
      const screen = await screenOf(
        <WriteBox theme={theme} columns={80} mode={mode} hasKeys={hasKeys}>
          <Text>words</Text>
        </WriteBox>,
        80,
      );
      const lines = [screen[0]!, screen[2]!].map((row) => new Set(row.filter(({ sign }) => sign === "─").map(({ colour }) => colour)));
      expect(lines[0]).toEqual(lines[1]);
      expect(lines[0]!.size).toBe(1);
      return { line: [...lines[0]!][0], mark: screen[1]!.find(({ sign }) => sign === "❯")!.colour };
    };
    expect(await colours("default")).toEqual({ line: rest, mark: accent });
    expect(await colours(undefined)).toEqual({ line: rest, mark: accent });
    for (const [mode, colour] of [["plan", waits], ["read-only", waits], ["auto-edit", good], ["full-access", bad]] as const) {
      const { line, mark } = await colours(mode);
      expect(mark, mode).toBe(colour);
      // A breath of the colour: neither the quiet line nor the full one.
      expect([rest, colour], mode).not.toContain(line);
      expect(await colours(mode, false), mode).toEqual({ line: rest, mark: rest });
    }
  });

  it("says at the right end what was just done, its first word white, and what did not work with a red word", async () => {
    const theme = lookIn("dark");
    const { bright, bad } = rolesOf(theme);
    const row = (
      await screenOf(
        <WriteBox
          theme={theme}
          columns={120}
          said={justDone("Copied 3 lines")}
          note="Up: change it"
          lastCells={1}
        >
          <Text> </Text>
        </WriteBox>,
        120,
      )
    )[1]!;
    expect(wordsOf(row).trim()).toMatch(/^❯ +Copied 3 lines$/u);
    expect(row.find(({ sign }) => sign === "C")).toMatchObject({ colour: bright, bold: true });
    expect(justDone("Not copied: the terminal said no", true)).toEqual([
      { text: "Not copied", tone: "bad", bold: true },
      { text: ": the terminal said no", tone: "muted" },
    ]);
    expect(bad).not.toBe(bright);
  });
});

describe("a card that one writes into", () => {
  it("has half a row at its edges in a low window where it is asked to, and elsewhere no row more than it had", async () => {
    const card = (rows: number, more = {}) =>
      texts(
        <KeyCard
          theme={lookIn("dark")}
          columns={80}
          rows={rows}
          title="Paste an API key"
          hints={["Enter saves", "Esc back"]}
          {...more}
        >
          <Text>words</Text>
        </KeyCard>,
        80,
      );
    expect((await card(24)).map((row) => row.trim())).toEqual([
      "Paste an API key",
      "words",
      "Enter saves · Esc back",
    ]);
    const [above, title, words, keys, below, ...rest] = (await card(24, { hasEdges: true })).map(
      (row) => row.trim(),
    );
    expect([title, words, keys, rest.length]).toEqual([
      "Paste an API key",
      "words",
      "Enter saves · Esc back",
      0,
    ]);
    expect([above, below]).toEqual([
      expect.stringMatching(/^▄+$/u),
      expect.stringMatching(/^▀+$/u),
    ]);
    expect(await card(40, { hasEdges: true })).toEqual(await card(40));
  });
});

describe("the keys", () => {
  it("stand in one order, with what each does behind them", () => {
    expect(keysOf().join(" · ")).toBe("Up and Down move · Enter chooses · Esc back");
    expect(
      keysOf({ hasGroups: true, enter: "takes it", isSearched: true, isWorking: true }).join(" · "),
    ).toBe(
      "Up and Down move · Left and Right: groups · Enter takes it · Type to search · Esc back · Esc again: stop",
    );
    expect(keysOf({ enter: ": on or off", esc: ": no" }).join(" · ")).toBe(
      "Up and Down move · Enter: on or off · Esc: no",
    );
    expect(keysOf({ moves: false })).toEqual(["Esc back"]);
    // The last row of a permission card is not touched.
    expect(keysOf({ enter: "answers", esc: "denies", isPermission: true }).join(" · ")).toBe(
      "Up and Down choose · Enter answers · Esc denies",
    );
  });

  it("a row that is too long goes on in the next one, broken between two keys", () => {
    expect(foldKeys(keysOf({ enter: "answers", esc: "denies", isPermission: true }), 34)).toEqual([
      "Up and Down choose · Enter answers",
      "Esc denies",
    ]);
    expect(foldKeys(keysOf(), 200)).toHaveLength(1);
  });
});

describe("folded words", () => {
  it("a word of several colours stays whole, and no hole is left above the last row", () => {
    const rows = foldWords(
      ["open ", { text: "src/", tone: "muted" }, { text: "cart.js", tone: "omega" }, " now"],
      12,
    );
    expect(rows.map((row) => row.map(({ text }) => text).join(""))).toEqual([
      "open",
      "src/cart.js",
      "now",
    ]);
    expect(
      foldWords("Enter: answer it. Until then the agent waits, everything else goes on.", 34).map(
        (row) => row.map(({ text }) => text).join(""),
      ),
    ).toEqual(["Enter: answer it. Until then the", "agent waits, everything", "else goes on."]);
    // Words that look the same are one text.
    expect(foldWords("one two three", 40)).toEqual([
      [{ text: "one two three", tone: undefined, bold: undefined }],
    ]);
  });
});

describe("the table of sizes", () => {
  it("is the one of the guide", () => {
    expect(sizesOf(200, 50)).toEqual({
      hasLargeStar: true,
      isWide: true,
      hasSecondColumn: true,
      hasContextBar: true,
      hasMoney: true,
      bottomRows: 2,
      topHint: "sentence",
      isAiry: true,
      rowsOfAgent: 2,
      rowsOfWork: 12,
      hasLinesAround: true,
      listHidesChat: false,
    });
    expect(sizesOf(100, 30)).toMatchObject({
      hasLargeStar: false,
      isWide: true,
      rowsOfAgent: 1,
      rowsOfWork: 8,
      isAiry: true,
    });
    expect(sizesOf(80, 24)).toMatchObject({
      isWide: false,
      hasSecondColumn: true,
      hasContextBar: false,
      topHint: "key",
      isAiry: false,
      bottomRows: 2,
    });
    expect(sizesOf(60, 20)).toMatchObject({
      hasSecondColumn: false,
      hasMoney: false,
      rowsOfWork: 5,
      bottomRows: 2,
    });
    expect(sizesOf(40, 12)).toMatchObject({
      bottomRows: 1,
      topHint: "none",
      rowsOfWork: 2,
      listHidesChat: true,
    });
    expect(sizesOf(40, 12)).toBe(sizesOf(40, 12));
  });
});

describe("the thin frame", () => {
  it("has as much room for words as a surface in every window: the rows of a permission card are counted with it", async () => {
    for (const columns of [40, 44, 59, 60, 80, 100, 140]) {
      const room = insideMargins(columns);
      const theme = lookIn("none");
      const screen = await screenOf(
        <Surface theme={theme} columns={columns} hasKeys>
          <Row theme={theme} pieces={[{ at: 0, words: "x".repeat(room) }]} />
          <MarkedRow theme={theme} words={"y".repeat(room)} />
          <Surface theme={theme} hasKeys>
            <Row theme={theme} pieces={[{ at: 0, words: "z".repeat(room) }]} />
          </Surface>
        </Surface>,
        columns,
      );
      const rows = screen.map(wordsOf);
      expect(rows.join("\n").match(/[xyz]/gu), String(columns)).toHaveLength(3 * room);
      expect(rows.join("\n"), String(columns)).not.toContain("…");
      expect(
        rows.filter((row) => row.includes("┌")),
        "one frame",
      ).toHaveLength(1);
      expect(
        rows.slice(1, -1).every((row) => /^ *│.*│$/u.test(row)),
        rows.join("\n"),
      ).toBe(true);
      expect(rows[2], "a blank stands behind the sign").toMatch(/│❯ y/u);
    }
  });
});

describe("a row on the surface", () => {
  it("says a word underlined only where it was asked to", async () => {
    const [row] = await screenOf(
      <Row
        theme={lookIn("none")}
        columns={60}
        pieces={[{ at: 0, words: ["a", { text: "b", underline: true }] }]}
      />,
      60,
    );
    expect(row!.filter(({ underlined }) => underlined).map(({ sign }) => sign)).toEqual(["b"]);
  });
});
