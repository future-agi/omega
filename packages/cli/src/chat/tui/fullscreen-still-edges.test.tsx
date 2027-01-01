/**
 * While somebody reads further up, only the text moves. Every picture is read from a real terminal screen and compared with the same chat
 * drawn at once in a window that holds all of it, which says what stands in which row.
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
import { Box, render, Text, type DOMElement } from "ink";
import { useRef } from "react";
import { FullscreenTranscript } from "./components/FullscreenTranscript.js";
import type { WaysDown } from "./scroll-rows.js";
import { defaultTuiTheme } from "./theme.js";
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

const MARK = /\bq\d{5}\b/u;
let marks = 0;
const mark = (): string => `q${String((marks += 1)).padStart(5, "0")}`;
const rowsOf = (count: number, row: (at: number) => string): string =>
  Array.from({ length: count }, (_, at) => row(at)).join("\n");

/** Questions, sentences, the output of commands, tables, code and lists. */
const turns = (count: number): readonly TuiMessage[] =>
  Array.from({ length: count }, (_, at): readonly TuiMessage[] => [
    { id: `u${at}`, role: "user", text: `${mark()} what about part ${at}?` },
    {
      id: `a${at}`,
      role: "assistant",
      text: `${mark()} I look at it.\n\n${rowsOf(3, (i) => `${mark()} sentence ${i}\n`)}`,
    },
    {
      id: `t${at}`,
      role: "tool",
      text: "",
      tool: {
        name: "shell",
        state: "ok",
        detail: "ls",
        output: rowsOf(9 + at * 4, () => `${mark()} output`),
      },
    },
    {
      id: `b${at}`,
      role: "assistant",
      text: [
        `| Name | What |\n| --- | --- |\n${rowsOf(4, () => `| ${mark()} | a price |`)}`,
        `\`\`\`ts\n${rowsOf(7, (i) => `const ${mark()} = ${i};`)}\n\`\`\``,
        rowsOf(5, (i) => `- ${mark()} point ${i}`),
      ].join("\n\n"),
    },
  ]).flat();

function Chat({
  messages,
  columns,
  rows,
  api,
}: {
  readonly messages: readonly TuiMessage[];
  readonly columns: number;
  readonly rows: number;
  readonly api: { now?: Transcript };
}) {
  const regionRef = useRef<DOMElement | null>(null);
  const boxRef = useRef<DOMElement | null>(null);
  const liveRef = useRef<DOMElement | null>(null);
  const waysDown = useRef<WaysDown>({
    hasKeys: true,
    escStops: false,
    hasMouse: true,
  });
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
        outputMax={1000}
        begins={omegaBegins(messages, () => true)}
      />
      <Box height={5} flexShrink={0} flexDirection="column">
        {[1, 2, 3, 4, 5].map((at) => (
          <Text key={at}>under the chat</Text>
        ))}
      </Box>
    </Box>
  );
}

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

type Picture = readonly string[];
/** The pictures with a scroll bar: there one reads further up. */
const withBar = new WeakSet<Picture>();
const isUp = (picture: Picture): boolean => withBar.has(picture);

/** `asked`: the height that the program is told, by which it decides whether surfaces have edges. */
async function open(
  messages: readonly TuiMessage[],
  columns: number,
  rows: number,
  asked: number = rows,
) {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, convertEol: true });
  const pictures: Picture[] = [];
  const read = (): Picture => {
    const { active } = terminal.buffer;
    const painted = Array.from(
      { length: rows },
      (_, at) => active.getLine(active.baseY + at)?.translateToString(true) ?? "",
    );
    const all = painted.map((row) => row.replace(/\u2590$/u, "").trimEnd());
    const end = all.findIndex((row) => row.trim() === "under the chat");
    const picture = end < 0 ? [] : all.slice(0, end);
    if (painted.some((row) => row.endsWith("\u2590"))) withBar.add(picture);
    return picture;
  };
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns,
    rows: asked,
    write: (chunk: string): boolean => {
      terminal.write(chunk, () => {
        const now = read();
        if (now.length > 0 && now.join("\n") !== pictures.at(-1)?.join("\n")) pictures.push(now);
      });
      return true;
    },
  }) as unknown as NodeJS.WriteStream;
  const api: { now?: Transcript } = {};
  const instance = render(<Chat messages={messages} columns={columns} rows={rows} api={api} />, {
    stdout,
    stderr: stdout,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
    terminal.dispose();
  });
  const last = messages.at(-1)!.text;
  const end = [...last.matchAll(/\bq\d{5}\b/gu)].at(-1)![0];
  const isAtEnd = (picture: Picture | undefined): boolean =>
    picture?.some((row) => row.includes(end)) === true && !isUp(picture);
  const until = async (isThere: (picture: Picture) => boolean, what: string): Promise<Picture> =>
    vi.waitFor(
      () => {
        const picture = pictures.at(-1);
        if (picture === undefined || !isThere(picture))
          throw new Error(`${what}\n${picture?.join("\n")}`);
        return picture;
      },
      { timeout: 10_000, interval: 5 },
    );
  await until(isAtEnd, "the newest line");
  return { pictures, api, until, isAtEnd };
}
type Opened = Awaited<ReturnType<typeof open>>;

interface Whole {
  readonly rows: Picture;
  readonly at: ReadonlyMap<string, number>;
}

/** The own message that stays at the top while one reads further up. */
const OWN = /^\s*❯\s+/u;

async function wholeOf(
  messages: readonly TuiMessage[],
  columns: number,
  height: number,
): Promise<Whole> {
  const { pictures } = await open(messages, columns, 1500, height);
  const all = pictures.at(-1)!;
  // The window is higher than the chat: it begins at the first row with something in it.
  const rows = all.slice(all.findIndex((row) => row.trim() !== ""));
  const at = new Map(
    rows.flatMap((row, place) => (MARK.test(row) ? [[MARK.exec(row)![0], place] as const] : [])),
  );
  return { rows, at };
}

/** The row of the chat that stands at the top of a picture. The first two rows do not count: the own message can stand there. */
function topOf(picture: Picture, whole: Whole): number | undefined {
  const votes = new Map<number, number>();
  picture.forEach((row, at) => {
    const place = at < 2 ? undefined : whole.at.get(MARK.exec(row)?.[0] ?? "");
    if (place !== undefined) votes.set(place - at, (votes.get(place - at) ?? 0) + 1);
  });
  return [...votes].sort((one, other) => other[1] - one[1])[0]?.[0];
}

/** What is wrong in a picture further up: a row that is not the row of the chat, its sign included. */
function wrongIn(picture: Picture, whole: Whole): readonly string[] {
  const top = topOf(picture, whole);
  if (top === undefined) return ["no row of the chat is there"];
  if (!isUp(picture)) return ["no scroll bar"];
  const wrong: string[] = [];
  const hasOwn = OWN.test(picture[0]!);
  // The own message and the empty row below it, unless the next one begins right there.
  const from = !hasOwn ? 0 : picture[1]!.trim() === "" ? 2 : 1;
  for (let at = hasOwn ? 1 : 0; at < picture.length; at += 1) {
    const inChat = at < from ? "" : (whole.rows[top + at] ?? "");
    if (picture[at] !== inChat) wrong.push(`row ${at}: "${picture[at]}" for "${inChat}"`);
  }
  return wrong;
}

const isAt = (top: number, whole: Whole) => (picture: Picture) => topOf(picture, whole) === top;

/** Once up to the first row and back: then every message was drawn, and no height is a guess. */
async function drawnOnce(chat: Opened, whole: Whole): Promise<void> {
  chat.api.now!.scrollBy(1);
  await chat.until(isUp, "the end is left");
  for (let top = whole.rows.length; top > 0; ) {
    chat.api.now!.scrollBy(8);
    const was = top;
    await chat.until((picture) => (topOf(picture, whole) ?? was) < was, `further up than ${was}`);
    top = topOf(chat.pictures.at(-1)!, whole)!;
  }
  chat.api.now!.toLatest();
  await chat.until(chat.isAtEnd, "the newest line again");
}

describe.each([
  [120, 34],
  [80, 24],
  [200, 50],
])("reading further up in a window of %i by %i", (columns, rows) => {
  it("each row up moves the text by one row and nothing else, down to the last row of the window", async () => {
    const messages = turns(5);
    const whole = await wholeOf(messages, columns, rows);
    const chat = await open(messages, columns, rows);
    await drawnOnce(chat, whole);
    chat.api.now!.scrollBy(1);
    const last = await chat.until(isUp, "the end is left");
    let top = topOf(last, whole)!;
    const wrong: string[] = [];
    chat.pictures.length = 0;
    for (const by of [...Array<number>(60).fill(1), ...Array<number>(40).fill(-1)]) {
      chat.api.now!.scrollBy(by);
      const next = await chat.until(isAt(top - by, whole), `${by} from ${top}`);
      for (const picture of chat.pictures.splice(0, Infinity))
        wrong.push(
          ...wrongIn(picture, whole).map((one) => `${topOf(picture, whole)}, ${one}`),
        );
      chat.pictures.push(next);
      top -= by;
    }
    expect(wrong.slice(0, 12), `${wrong.length} things`).toEqual([]);
  }, 60_000);
});

it.each([
  [60, 20],
  [80, 24],
  [120, 40],
])(
  "a page up and a page down skip no line in a window of %i by %i",
  async (columns, rows) => {
    const messages = turns(4);
    const whole = await wholeOf(messages, columns, rows);
    const chat = await open(messages, columns, rows);
    await drawnOnce(chat, whole);
    const place = (picture: Picture): number =>
      chat.isAtEnd(picture) ? whole.rows.length : (topOf(picture, whole) ?? Number.NaN);
    for (const [direction, isThere] of [
      ["up", (picture: Picture) => (topOf(picture, whole) ?? 1) <= 0],
      ["down", chat.isAtEnd],
    ] as const) {
      const seen = new Set<string>();
      for (let picture = chat.pictures.at(-1)!; ; ) {
        // At the first row of the chat the own message stands in its own place.
        for (const row of picture.slice(OWN.test(picture[0]!) && topOf(picture, whole) !== 0 ? 1 : 0))
          if (MARK.test(row)) seen.add(MARK.exec(row)![0]);
        if (isThere(picture)) break;
        const was = place(picture);
        chat.api.now!.page(direction);
        picture = await chat.until((now) => Math.abs(place(now) - was) > 0, `a page ${direction}`);
      }
      expect(
        [...whole.at.keys()].filter((one) => !seen.has(one)),
        direction,
      ).toEqual([]);
    }
  },
  60_000,
);

it("a button that is pressed at the newest line moves nothing in the chat", async () => {
  const chat = await open(turns(3), 120, 34);
  const before = chat.pictures.at(-1)!;
  chat.pictures.length = 0;
  const { selection } = chat.api.now!;
  selection.mouse({ kind: "press", button: "left", col: 20, row: 12 });
  selection.mouse({ kind: "drag", button: "left", col: 30, row: 14 });
  selection.mouse({ kind: "release", button: "left", col: 30, row: 14 });
  chat.api.now!.scrollBy(1);
  await chat.until(isUp, "the end is left");
  for (const picture of chat.pictures.filter((one) => !isUp(one))) expect(picture).toEqual(before);
});
