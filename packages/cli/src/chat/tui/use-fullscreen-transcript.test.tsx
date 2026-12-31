/**
 * The upper edge of the full-screen chat, read from a real terminal screen: the person's own message and Omega's name while one is further
 * down, and only whole things while a list or a question stands below the chat.
 */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const saved = vi.hoisted(() => {
  // Ink draws nothing between where it takes itself for a build machine, and chalk looks once whether colours are wanted.
  const env = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
    FORCE_COLOR: process.env.FORCE_COLOR,
  };
  Object.assign(process.env, { CI: "false", CONTINUOUS_INTEGRATION: "false", FORCE_COLOR: "3" });
  return env;
});

import { Terminal } from "@xterm/headless";
import { Box, render, Text, useStdout, type DOMElement } from "ink";
import { cloneElement, useRef } from "react";
import { FullscreenTranscript } from "./components/FullscreenTranscript.js";
import { barColumn } from "./page.js";
import type { WaysDown } from "./scroll-rows.js";
import { defaultTuiTheme, rolesOf } from "./theme.js";
import type { TuiMessage } from "./types.js";
import {
  useFullscreenTranscript,
  type FullscreenTranscript as Transcript,
} from "./use-fullscreen-transcript.js";
import { omegaBegins } from "./who-speaks.js";

afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

/** What was written to the screens and what of it a screen has not read yet, and how the newest chat paints a picture that waits. */
const drawing: { writes: number; unread: number; paint?: () => void } = { writes: 0, unread: 0 };
/**
 * Until the picture stands. A picture can wait for its turn, long where this machine is slow: so what waits is painted now, until nothing
 * more comes. A fixed time looks at a picture that is still to come when many tests run at once.
 */
async function settled(): Promise<void> {
  for (let still = 0; still < 3; ) {
    const before = drawing.writes;
    await new Promise((resolve) => setTimeout(resolve, 5));
    drawing.paint?.();
    do await new Promise((resolve) => setImmediate(resolve));
    while (drawing.unread > 0);
    still = drawing.writes === before ? still + 1 : 0;
  }
}

class Screen extends EventEmitter {
  readonly isTTY = true;
  constructor(
    readonly columns: number,
    public rows: number,
    private readonly terminal: Terminal,
  ) {
    super();
  }
  write = (chunk: string): boolean => {
    drawing.writes += 1;
    drawing.unread += 1;
    this.terminal.write(chunk, () => (drawing.unread -= 1));
    return true;
  };
}

const PARAGRAPHS = (count: number, name = "paragraph"): string =>
  Array.from(
    { length: count },
    (_, at) =>
      `The ${name} number ${at + 1} begins here and goes on for so long that a window needs two rows or more for the whole of it, whatever its width is.`,
  ).join("\n\n");
const said = (id: string, role: "user" | "assistant", text: string): TuiMessage => ({
  id,
  role,
  text,
});

function Chat({
  messages,
  columns,
  rows,
  card,
  busy,
  isLow,
  api,
}: {
  readonly messages: readonly TuiMessage[];
  readonly columns: number;
  readonly rows: number;
  readonly card: number;
  readonly busy: boolean;
  readonly isLow: boolean;
  readonly api: { now?: Transcript; drawn?: number };
}) {
  api.drawn = (api.drawn ?? 0) + 1;
  const { paintPending } = useStdout();
  drawing.paint = paintPending;
  const regionRef = useRef<DOMElement | null>(null);
  const boxRef = useRef<DOMElement | null>(null);
  const liveRef = useRef<DOMElement | null>(null);
  const waysDown = useRef<WaysDown>({
    hasKeys: true,
    escStops: false,
    hasMouse: true,
  });
  waysDown.current = {
    ...waysDown.current,
    hasKeys: card === 0,
    hasCard: card > 0,
    escStops: busy,
  };
  const chat = useFullscreenTranscript({
    enabled: true,
    messages,
    columns,
    layoutKey: "",
    fallbackViewportRows: rows - 6,
    windowHeight: rows,
    boxRef,
    liveRef,
    theme: defaultTuiTheme,
    isRead: false,
    motion: "off",
    waysDown,
    copy: () => [],
    copySaid: () => {},
  });
  api.now = chat;
  return (
    <Box flexDirection="column" height={rows} width={columns}>
      <FullscreenTranscript
        theme={defaultTuiTheme}
        messages={chat.visible}
        gap={chat.gap}
        regionRef={regionRef}
        viewportRef={chat.viewportRef}
        contentRef={chat.contentRef}
        columns={columns}
        isLow={isLow}
        begins={omegaBegins(messages, () => true)}
      />
      <Box height={card === 0 ? 5 : card} flexShrink={0} flexDirection="column">
        {Array.from({ length: card === 0 ? 5 : card }, (_, at) => (
          <Text key={at}>below</Text>
        ))}
      </Box>
    </Box>
  );
}

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function open(
  messages: readonly TuiMessage[],
  columns: number,
  rows: number,
  { card = 0, busy = false, isLow = false } = {},
) {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, convertEol: true });
  const screen = new Screen(columns, rows, terminal);
  const stdout = screen as unknown as NodeJS.WriteStream;
  const api: { now?: Transcript; drawn?: number } = {};
  const chat = (
    <Chat
      messages={messages}
      columns={columns}
      rows={rows}
      card={card}
      busy={busy}
      isLow={isLow}
      api={api}
    />
  );
  const options = { stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false };
  const instance = render(chat, options);
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
    terminal.dispose();
  });
  const seen = (): readonly string[] => {
    const all = Array.from(
      { length: terminal.rows },
      (_, at) =>
        terminal.buffer.active
          .getLine(terminal.buffer.active.baseY + at)
          ?.translateToString(true)
          .replace(/\u2590$/u, "")
          .trimEnd() ?? "",
    );
    return all.slice(
      0,
      all.findIndex((row) => row.trim() === "below"),
    );
  };
  await vi.waitFor(() => expect(seen().join("")).not.toBe(""));
  await settled();
  /** The column of the scroll bar in these rows, and its colour: the last one, or beside the chat in a wide window. */
  const bar = (): readonly string[] =>
    Array.from({ length: seen().length }, (_, at) => {
      const cell = terminal.buffer.active
        .getLine(terminal.buffer.active.baseY + at)
        ?.getCell(barColumn(columns));
      return cell?.getChars() === "\u2590" ? `#${cell.getFgColor().toString(16)}` : "";
    });
  /** The window gets another height, and the App draws itself for it once. */
  const heightTo = (height: number): void => {
    terminal.resize(columns, height);
    screen.rows = height;
    screen.emit("resize");
    instance.rerender(cloneElement(chat, { rows: height }));
  };
  const say = async (all: readonly TuiMessage[]): Promise<void> => {
    instance.rerender(cloneElement(chat, { messages: all }));
    await settled();
  };
  return { seen, bar, api, heightTo, say, again: () => instance.rerender(cloneElement(chat)) };
}

describe("the upper edge of the chat", () => {
  it("has the own message, an empty row, and Omega's star beside the first words that one sees", async () => {
    const { seen } = await open(
      [said("u1", "user", "explain it"), said("a1", "assistant", PARAGRAPHS(20))],
      120,
      40,
    );
    expect(seen()[0]).toMatch(/^You {5}explain it$/u);
    expect(seen()[1]).toBe("");
    const first = seen()
      .slice(2)
      .find((row) => row !== "")!;
    expect(first).toMatch(/^ *◆ {5}\S/u);
    expect(seen().filter((row) => row.includes("◆"))).toHaveLength(1);
  });

  it("the star is away while the turn runs, and no window gives a row of the text for it", async () => {
    const messages = [said("u1", "user", "explain it"), said("a1", "assistant", PARAGRAPHS(20))];
    const wide = await open(messages, 120, 40, { busy: true });
    expect(wide.seen().join("\n")).not.toMatch(/Omega|◆/u);
    const narrow = await open(messages, 60, 24);
    expect(narrow.seen()[0]).toMatch(/^ {3}You {2}explain it$/u);
    expect(narrow.seen()[1]).toBe("");
    expect(narrow.seen()[2]).toMatch(/^ {3}\S/u);
    expect(narrow.seen().join("\n")).not.toContain("Omega");
    // A low window gives no row for air.
    const low = await open(messages, 60, 20);
    expect(low.seen().slice(0, 2)).toEqual([
      expect.stringMatching(/^ {3}You {2}explain it/u),
      expect.stringMatching(/^ {3}\S/u),
    ]);
  });

  it("the name never lies over the first words of an answer, and says so where they are out of sight", async () => {
    const lines = Array.from({ length: 24 }, (_, at) => `- point ${at + 1}`).join("\n");
    const of = (points: number): readonly TuiMessage[] => [
      said("u1", "user", "make a website"),
      said(
        "a1",
        "assistant",
        `It runs. Open http://localhost:8123 now.\n\n${lines.split("\n").slice(0, points).join("\n")}`,
      ),
    ];
    const saw = new Set<string>();
    for (const rows of [22, 24])
      for (let points = 10; points <= 20; points += 1) {
        const { seen } = await open(of(points), 80, rows);
        const all = seen().join("\n");
        const name = seen().find((row) => row.includes("Omega"));
        const isThere = all.includes("http://localhost:8123");
        if (name !== undefined) expect(name.trim(), `${rows}, ${points}:\n${all}`).toBe("◆ Omega");
        saw.add(isThere ? "there" : "cut");
        // Its row is the fifth of the chat: it goes when the person's own row, and in a high window the empty one below that, need the place.
        expect(isThere, `${rows}, ${points}:\n${all}`).toBe(points <= (rows === 24 ? 15 : 14));
      }
    expect(saw).toEqual(new Set(["there", "cut"]));
  }, 120_000);

  it("the name never stands alone: where it would take the last words of an answer, these stay", async () => {
    let looked = 0;
    const card: TuiMessage = {
      id: "cmd-1",
      role: "system",
      text: "Cost so far\nthis chat: 9,000 tokens\nyour messages: 1 sent\nthe price is an estimate",
    };
    for (const before of [said("a1", "assistant", PARAGRAPHS(12)), card])
      for (const rows of [24, 30])
        for (let lines = 5; lines <= rows - 6; lines += 1) {
          const { seen } = await open(
            [
              said("u1", "user", "explain it"),
              before,
              said("u2", "user", "and the rest"),
              said(
                "a2",
                "assistant",
                Array.from({ length: lines }, (_, at) => `- point ${at + 1}`).join("\n"),
              ),
            ],
            80,
            rows,
          );
          const words = seen().filter((row) => /\p{L}/u.test(row));
          const name = words.findIndex((row) => row.includes("Omega"));
          if (name >= 0) expect(words[name + 1], words.join("\n")).not.toMatch(/^ *You /u);
          looked += 1;
        }
    expect(looked).toBeGreaterThan(50);
  }, 60_000);

  it("a table right below the name is where the answer begins, too", async () => {
    const table = `| What | Saves |\n| --- | --- |\n${Array.from({ length: 30 }, (_, at) => `| part ${at + 1} | ${at} ms |`).join("\n")}`;
    const starts = new Set<string>();
    for (let count = 10; count <= 22; count += 2) {
      const { seen } = await open(
        [
          said("u1", "user", "how fast is it"),
          said(
            "a1",
            "assistant",
            table
              .split("\n")
              .slice(0, count + 2)
              .join("\n"),
          ),
        ],
        80,
        24,
      );
      const all = seen().join("\n");
      const isWhole = all.includes("What");
      starts.add(String(isWhole));
      expect(all, all).toMatch(isWhole ? /◆ What/u : /^ +You {2}how fast is it\n\n {4}part/u);
    }
    expect(starts).toEqual(new Set(["true", "false"]));
  }, 120_000);

  it("a chat that fits has none of it, and what Omega said before the person wrote has no name", async () => {
    const { seen } = await open(
      [said("u1", "user", "yes"), said("a1", "assistant", "Done.")],
      120,
      40,
    );
    expect(seen().join("\n")).not.toContain("Shift+Up");
    const notice: TuiMessage = { id: "s1", role: "system", text: PARAGRAPHS(20, "notice") };
    const only = await open([notice], 120, 40);
    expect(only.seen().join("\n")).not.toContain("Omega");
  });

  it("above a card the own message stays where all its words are to be seen, also when its upper edge is out of sight", async () => {
    const messages = [
      said("u0", "user", "first"),
      said("a0", "assistant", PARAGRAPHS(6)),
      said("u1", "user", "explain it"),
      said("a1", "assistant", PARAGRAPHS(4)),
    ];
    for (let card = 6; card <= 34; card += 1) {
      const { seen } = await open(messages, 60, 40, { card });
      expect(
        seen().filter((row) => row.includes("You  explain it")),
        `${card}:\n${seen().join("\n")}`,
      ).toHaveLength(1);
    }
  }, 120_000);

  it("above a card no block of code has lost its first line to the name of Omega", async () => {
    const lines = Array.from({ length: 5 }, (_, at) => `const line${at + 1} = ${at + 1};`).join(
      "\n",
    );
    const block = `The code is here.\n\n\`\`\`js\n${lines}\n\`\`\``;
    const messages = [
      said("u1", "user", "explain it"),
      said("a1", "assistant", Array.from({ length: 6 }, () => block).join("\n\n")),
    ];
    // In no window a surface has an edge of its own.
    for (const [rows, isLow] of [
      [40, false],
      [28, true],
    ] as const)
      for (let card = 6; card <= rows - 14; card += 1) {
        const { seen } = await open(messages, 60, rows, { card, isLow });
        const first = seen()
          .slice(1)
          .find((row) => /\w/u.test(row) && !row.includes("Omega"));
        expect(first, `${rows}, ${card}:\n${seen().join("\n")}`).toMatch(
          /^ {3}(?:The code is here\.|const line1 = 1;(?: +JavaScript)?)$/u,
        );
      }
  }, 60_000);

  it("above a card only whole things stand, and the way to the own message is away; by hand one reads row by row", async () => {
    const messages = [said("u1", "user", "explain it"), said("a1", "assistant", PARAGRAPHS(20))];
    // Whatever the height of the card is, the first row that one sees is the beginning of a paragraph.
    for (let card = 12; card <= 20; card += 1) {
      const { seen } = await open(messages, 60, 40, { card });
      expect(seen()[0], String(card)).toMatch(/^ {3}You {2}explain it$/u);
      const first = seen()
        .slice(1)
        .filter((row) => row !== "" && !row.includes("Omega"))[0]!;
      expect(first, String(card)).toMatch(/^ {3}The paragraph number \d+ begins/u);
      const wide = await open(messages, 120, 40, { card });
      expect(
        wide
          .seen()
          .slice(1)
          .find((row) => row !== ""),
        String(card),
      ).toMatch(/^ *◆ {5}The paragraph number \d+ begins/u);
    }
    const { api, seen } = await open(messages, 60, 40);
    const starts = new Set<boolean>();
    for (let step = 0; step < 5; step += 1) {
      api.now!.scrollBy(1);
      await settled();
      starts.add(
        /^ {3}The paragraph/u.test(
          seen()
            .slice(1)
            .filter((row) => row !== "" && !row.includes("Omega"))[0]!,
        ),
      );
    }
    expect(starts, "read by hand a paragraph goes out row by row").toEqual(new Set([true, false]));
  }, 120_000);
});

describe("the scroll bar at the right of the chat", () => {
  it.each([
    [80, 24],
    [120, 40],
    [200, 50],
  ])(
    "is there while one reads further up in %i by %i, takes no word away, and is gone at the end",
    async (columns, rows) => {
      const messages = Array.from({ length: 12 }, (_, at) => [
        said(`u${at}`, "user", `question ${at}`),
        said(`a${at}`, "assistant", PARAGRAPHS(at === 5 ? 30 : 4, `part ${at} paragraph`)),
      ]).flat();
      const { seen, bar, api } = await open(messages, columns, rows);
      const rest = settled;
      expect(bar().filter((cell) => cell !== "")).toEqual([]);
      const { text, raised } = rolesOf(defaultTuiTheme);
      const thumb = (): number => bar().indexOf(text);
      const places: number[] = [];
      for (let page = 0; page < 60 && places.at(-1) !== 0; page += 1) {
        api.now!.page("up");
        await rest();
        places.push(thumb());
        expect(new Set(bar()), `page ${page}`).toEqual(new Set([text, raised]));
      }
      expect(places.at(-1)).toBe(0);
      expect(
        places.every((at, i) => i === 0 || at <= places[i - 1]!),
        places.join(" "),
      ).toBe(true);
      expect(seen().join("\n")).not.toMatch(/New message|below|newest/u);
      api.now!.toLatest();
      await rest();
      expect(bar().filter((cell) => cell !== "")).toEqual([]);
    },
    120_000,
  );
});

describe("a window that gets taller while one reads further up", () => {
  it.each([25, 30, 50])("keeps the bar and the own message, at %i rows", async (height) => {
    const { seen, bar, api, heightTo } = await open(
      [said("u1", "user", "the question"), said("a1", "assistant", PARAGRAPHS(80))],
      80,
      24,
    );
    for (let page = 0; page < 3; page += 1) {
      api.now!.page("up");
      await settled();
    }
    const { text, raised } = rolesOf(defaultTuiTheme);
    const signs = () => [new Set(bar()), seen().join("\n").includes("the question")];
    expect(signs()).toEqual([new Set([text, raised]), true]);
    heightTo(height);
    await settled();
    expect(seen().length).toBe(height - 5);
    expect(signs()).toEqual([new Set([text, raised]), true]);
  });
});

describe("a place that was found", () => {
  it("stands on the screen, never behind the own message or the name above the text", async () => {
    const points = Array.from({ length: 80 }, (_, at) => `- point ${at + 1}: this is one row`).join(
      "\n",
    );
    const messages = [said("u1", "user", "explain it"), said("a1", "assistant", points)];
    const rest = settled;
    for (const columns of [120, 60]) {
      const { seen, api } = await open(messages, columns, 40, { busy: true });
      const first = Number(/point (\d+):/u.exec(seen().join("\n"))![1]);
      // The first that one sees, and those right behind the rows above it.
      for (let point = first; point > first - 5; point -= 1) {
        const words = `point ${point}:`;
        api.now!.find.open();
        await rest();
        api.now!.find.type(words);
        await rest();
        expect(api.now!.find.snapshot().result).toBe("only");
        expect(seen().join("\n"), `${columns}, ${point} of ${first}`).toContain(words);
        api.now!.find.close();
        api.now!.toLatest();
        await rest();
      }
      api.now!.find.open();
      api.now!.find.type("not in this chat");
      await rest();
      expect(api.now!.find.snapshot().result).toBe("none");
      api.now!.find.close();
    }
  }, 120_000);
});

describe("a turn of the wheel", () => {
  const long = Array.from({ length: 12 }, (_, at) => [
    said(`u${at}`, "user", `question ${at}`),
    said(`a${at}`, "assistant", PARAGRAPHS(6, `part of answer ${at}`)),
  ]).flat();

  it("puts what is drawn already to another row, and does not draw the App for that", async () => {
    const { seen, api } = await open(long, 100, 40);
    api.now!.scrollBy(6); // the end is left: the App has to know. No message leaves the drawn part in the next steps.
    await settled();
    const before = seen();
    const drawn = api.drawn!;
    for (let step = 0; step < 4; step += 1) {
      api.now!.scrollBy(1);
      await settled();
    }
    expect(api.drawn).toBe(drawn);
    expect(seen().slice(8, 30)).toEqual(before.slice(4, 26));
  });

  it("shows the same as a drawing of the whole App, wherever it stands, and ends at the newest line", async () => {
    const { seen, api, again } = await open(long, 100, 40);
    const end = seen();
    let without = 0;
    for (const step of [3, 3, 7, 2, 31, 40, 5, -4, -9, 60, 1, -30, -44, 12]) {
      const drawn = api.drawn!;
      api.now!.scrollBy(step);
      await settled();
      if (api.drawn === drawn) without += 1;
      const wheel = seen();
      again();
      await settled();
      expect(seen(), String(step)).toEqual(wheel);
    }
    expect(without).toBeGreaterThan(3);
    for (let step = 0; step < 60; step += 1) api.now!.scrollBy(-3);
    await settled();
    expect(api.now!.atEnd()).toBe(true);
    expect(seen()).toEqual(end);
  }, 120_000);
});

describe("the way to the newest line", () => {
  const long = Array.from({ length: 8 }, (_, at) => [
    said(`u${at}`, "user", `question ${at}`),
    said(`a${at}`, "assistant", PARAGRAPHS(6, `part of answer ${at}`)),
  ]).flat();
  const last = (rows: readonly string[]): string => rows.filter((row) => row.trim() !== "").join("\n");

  it("is followed by itself: who stands at the end sees what comes", async () => {
    const { seen, api, say } = await open(long, 100, 40);
    await say([...long, said("a-new", "assistant", "the newest words of all")]);
    expect(last(seen())).toContain("the newest words of all");
    expect(api.now!.atEnd()).toBe(true);
    expect([api.now!.hasNewBelow(), api.now!.unreadBelowCount()]).toEqual([false, 0]);
  });

  it("moves nothing under who reads further up, and counts what Omega has said below", async () => {
    const { seen, api, say } = await open(long, 100, 40);
    api.now!.scrollBy(60);
    await settled();
    const read = seen();
    expect([api.now!.hasNewBelow(), api.now!.unreadBelowCount()]).toEqual([false, 0]);
    const more = [...long];
    for (const [at, words] of ["one", "two", "three"].entries()) {
      more.push(said(`new-u${at}`, "user", `asked elsewhere ${words}`), said(`new-a${at}`, "assistant", PARAGRAPHS(3, words)));
      await say([...more]);
      expect(seen().slice(0, 30), words).toEqual(read.slice(0, 30));
      expect([api.now!.hasNewBelow(), api.now!.unreadBelowCount()], words).toEqual([true, at + 1]);
    }
    // A step of the work and what the person wrote are nothing that Omega said.
    await say([...more, said("new-u9", "user", "one thing more")]);
    expect(api.now!.unreadBelowCount()).toBe(3);
  });

  it("is one jump: the newest line, nothing unread, and what comes next is followed again", async () => {
    const { seen, api, say } = await open(long, 100, 40);
    api.now!.scrollBy(200);
    await settled();
    const more = [...long, said("new", "assistant", "words that came meanwhile")];
    await say(more);
    expect(api.now!.unreadBelowCount()).toBe(1);
    const moved = api.drawn!;
    api.now!.scrollToBottom();
    await settled();
    expect(api.drawn! - moved, "no way through the rows between").toBeLessThanOrEqual(3);
    expect(last(seen())).toContain("words that came meanwhile");
    expect([api.now!.atEnd(), api.now!.hasNewBelow(), api.now!.unreadBelowCount()]).toEqual([true, false, 0]);
    await say([...more, said("newer", "assistant", "and these after it")]);
    expect(last(seen())).toContain("and these after it");
  });

  it("counts from the last look at the end, not from the first", async () => {
    const { api, say } = await open(long, 100, 40);
    api.now!.scrollBy(60);
    await say([...long, said("x1", "assistant", "first")]);
    api.now!.scrollToBottom();
    await settled();
    api.now!.scrollBy(60);
    await settled();
    expect(api.now!.unreadBelowCount()).toBe(0);
    await say([...long, said("x1", "assistant", "first"), said("x2", "assistant", "second")]);
    expect(api.now!.unreadBelowCount()).toBe(1);
  });

  it("is not left again by a wheel that still runs on when the jump comes", async () => {
    const { api } = await open(long, 100, 40);
    for (let at = 0; at < 12; at += 1) api.now!.wheelBy(1);
    api.now!.scrollToBottom();
    for (let at = 0; at < 6; at += 1) api.now!.wheelBy(1);
    await settled();
    expect(api.now!.atEnd()).toBe(true);
  });
});

describe("a hard swipe", () => {
  it("of a hundred reports in one second draws the App for a few of them only, and leaves none for later", async () => {
    const long = Array.from({ length: 40 }, (_, at) => [
      said(`u${at}`, "user", `question ${at}`),
      said(`a${at}`, "assistant", PARAGRAPHS(6, `part of answer ${at}`)),
    ]).flat();
    const { seen, api } = await open(long, 100, 40);
    const before = drawing.writes;
    const drawn = api.drawn!;
    for (let sent = 0; sent < 100; sent += 5) {
      for (let one = 0; one < 5; one += 1) api.now!.wheelBy(1);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await settled();
    expect(api.drawn! - drawn).toBeLessThan(20);
    expect(drawing.writes - before).toBeLessThan(100);
    const stands = seen();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await settled();
    expect(seen(), "nothing goes on by itself").toEqual(stands);
  });
});
