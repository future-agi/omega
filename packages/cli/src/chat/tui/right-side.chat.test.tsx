/**
 * The list beside the scrolling chat: every picture is read from a real terminal screen and compared with the picture of the same chat
 * without it.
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
import { type JobPage, madeUpJobs } from "./agent-groups.js";
import { FullscreenTranscript } from "./components/FullscreenTranscript.js";
import { type RightSideInput, type SideNow, sideRoom } from "./right-side.js";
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

const MESSAGES = Array.from({ length: 6 }, (_, turn): readonly TuiMessage[] => [
  { id: `u${turn}`, role: "user", text: `what about part ${turn}?` },
  {
    id: `a${turn}`,
    role: "assistant",
    text: [
      ...Array.from({ length: 8 }, (_, at) => `Sentence ${turn}.${at} about the checkout.`),
      `| Name | What |\n| --- | --- |\n| price ${turn} | a row of a table |`,
      `\`\`\`ts\nconst part = ${turn};\n\`\`\``,
    ].join("\n\n"),
  },
]).flat();

interface Seams {
  readonly side?: RightSideInput;
  readonly copied: string[];
  asks: boolean;
  /** A page stands in the place of the chat, with these words. */
  page?: string;
}

function Chat({
  columns,
  rows,
  api,
  seams,
}: {
  readonly columns: number;
  readonly rows: number;
  readonly api: { now?: Transcript };
  readonly seams: Seams;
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
    messages: MESSAGES,
    columns,
    layoutKey: "",
    fallbackViewportRows: rows - 5,
    windowHeight: rows,
    boxRef,
    liveRef,
    theme: defaultTuiTheme,
    isRead: false,
    motion: "off",
    waysDown,
    copy: (text) => (seams.copied.push(text), ["copied"]),
    copySaid: () => {},
    opensNow: () => !seams.asks,
    ...(seams.side === undefined ? {} : { rightSide: seams.side }),
  });
  api.now = chat;
  return (
    <Box flexDirection="column" height={rows} width={columns}>
      {seams.page !== undefined ? (
        <Box flexGrow={1}>
          <Text>{seams.page}</Text>
        </Box>
      ) : null}
      {seams.page !== undefined ? null : (
        <FullscreenTranscript
          theme={defaultTuiTheme}
          messages={chat.visible}
          gap={chat.gap}
          regionRef={regionRef}
          viewportRef={chat.viewportRef}
          contentRef={chat.contentRef}
          columns={columns}
          outputMax={1000}
          begins={omegaBegins(MESSAGES, () => true)}
        />
      )}
      <Box ref={boxRef} height={5} flexShrink={0} flexDirection="column">
        {[1, 2, 3, 4, 5].map((at) => (
          <Text key={at}>under the chat</Text>
        ))}
      </Box>
    </Box>
  );
}

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

/** The window, cell by cell: a sign and what it stands on. */
interface Picture {
  readonly text: readonly string[];
  readonly grounds: readonly (readonly number[])[];
}

async function open(columns: number, rows: number, current?: () => SideNow | undefined) {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, convertEol: true });
  const pictures: Picture[] = [];
  const read = (): Picture => {
    const lines = Array.from({ length: rows }, (_, at) => terminal.buffer.active.getLine(at)!);
    return {
      text: lines.map((line) => line.translateToString(false)),
      grounds: lines.map((line) =>
        Array.from({ length: columns }, (_, x) => line.getCell(x)!.getBgColor()),
      ),
    };
  };
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns,
    rows,
    write: (chunk: string): boolean => {
      // A picture is whole where the synchronized update ends.
      terminal.write(chunk, () => {
        if (chunk.includes("\u001B[?2026l")) pictures.push(read());
      });
      return true;
    },
  }) as unknown as NodeJS.WriteStream;
  const api: { now?: Transcript } = {};
  const opened: JobPage[] = [];
  const seams: Seams = {
    copied: [],
    asks: false,
    ...(current === undefined ? {} : { side: { current, onOpen: (page) => opened.push(page) } }),
  };
  const instance = render(<Chat columns={columns} rows={rows} api={api} seams={seams} />, {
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
  const rest = async (): Promise<Picture> => {
    for (let seen = -1; seen !== pictures.length; ) {
      seen = pictures.length;
      await new Promise((done) => setTimeout(done, 60));
    }
    return pictures.at(-1)!;
  };
  const room = current === undefined ? undefined : sideRoom(columns, rows);
  await vi.waitFor(
    () => {
      const latest = pictures.at(-1);
      expect(latest?.text.join("\n")).toContain("part = 5");
      if (room !== undefined) expect(latest?.grounds[0]?.[room.from]).toBe(SURFACE);
    },
    { timeout: 10_000 },
  );
  const first = await rest();
  // The very first pictures come before the chat is laid out and hooked to the terminal.
  pictures.splice(0, Infinity, first);
  const draw = (page: string | undefined): void => {
    if (page === undefined) delete seams.page;
    else seams.page = page;
    instance.rerender(<Chat columns={columns} rows={rows} api={api} seams={{ ...seams }} />);
  };
  return { pictures, api, opened, seams, rest, draw };
}
type Opened = Awaited<ReturnType<typeof open>>;

const jobs = madeUpJobs("two swarms");
const current = (): SideNow => ({ jobs });
const SURFACE = Number.parseInt(rolesOf(defaultTuiTheme).surface!.slice(1), 16);

/** Up through the chat and down again, and what stands there at the end of each way. */
async function walk({ api, rest }: Opened): Promise<readonly Picture[]> {
  const seen: Picture[] = [await rest()];
  for (const by of [1, 1, 1, 7, 12, 1, 25, 60, -1, -9, -30]) {
    api.now!.wheelBy(by);
    seen.push(await rest());
  }
  api.now!.page("up");
  seen.push(await rest());
  api.now!.toLatest();
  seen.push(await rest());
  return seen;
}

describe.each([
  [200, 50],
  [221, 61],
])("in a window of %i by %i", (columns, rows) => {
  const { from, columns: wide } = sideRoom(columns, rows)!;

  it("the list stands whole in every row of every picture, and the chat beside it is the same as without", async () => {
    const [chat, alone] = [await open(columns, rows, current), await open(columns, rows)];
    const [here, there] = [await walk(chat), await walk(alone)];
    const side = here[0]!.text.map((row) => row.slice(from));
    for (const words of [
      "2 swarms, 1 workflow",
      "13 agents working",
      "checkout",
      "german    ",
      "Running npm test",
      "npm start",
    ])
      expect(side.join("\n")).toContain(words);
    // The own message, the empty rows, the row about the lines below and the rows below the chat are among them.
    const all = here.map(({ text }) => text.map((row) => row.slice(0, from)).join("\n")).join("\n");
    for (const words of ["❯ ", "under the chat"]) expect(all).toContain(words);
    expect(chat.pictures.length).toBeGreaterThan(10);
    for (const { text, grounds } of chat.pictures)
      for (let row = 0; row < rows; row += 1) {
        if (text[row]!.slice(from) !== side[row])
          expect(text[row]!.slice(from), `row ${row}`).toBe(side[row]);
        const wrong = grounds[row]!.findIndex(
          (ground, x) => x >= from && ground !== (x < from + wide ? SURFACE : -1),
        );
        if (wrong >= 0)
          expect(`row ${row}, column ${wrong}: ${grounds[row]![wrong]}`).toBe(
            "the surface to its edge",
          );
      }
    here.forEach(({ text }, at) => {
      expect(text.map((row) => row.slice(0, from))).toEqual(
        there[at]!.text.map((row) => row.slice(0, from)),
      );
    });
    // Without it nothing stands there at all.
    expect(
      alone.pictures.every(({ text }) => text.every((row) => row.slice(from).trim() === "")),
    ).toBe(true);
  }, 60_000);

  it("the scroll bar stands beside the chat, with the list and without, and goes with the hand", async () => {
    const page = from - 3;
    for (const chat of [await open(columns, rows, current), await open(columns, rows)]) {
      chat.api.now!.scrollBy(20);
      const picture = await chat.rest();
      const bar = picture.text.flatMap((row, y) => (row[page + 1] === "\u2590" ? [y] : []));
      expect(bar.length, picture.text.join("\n")).toBe(rows - 5);
      expect(picture.text.some((row) => row.replace("\u2590", "").includes("\u2590"))).toBe(false);
      const button = (kind: "press" | "drag" | "release", row: number): boolean =>
        chat.api.now!.clicked({ kind, button: "left", col: page + 2, row });
      expect(button("press", rows - 8)).toBe(true);
      expect(button("drag", 1)).toBe(true);
      expect(button("release", 1)).toBe(true);
      expect((await chat.rest()).text.join("\n")).toContain("what about part 0?");
      expect(chat.opened).toEqual([]);
    }
  }, 60_000);

  it("marked and copied text holds no word of the list, and a mark that ends over it opens nothing", async () => {
    const chat = await open(columns, rows, current);
    const { selection, clicked } = chat.api.now!;
    const picture = await chat.rest();
    const row = picture.text.findIndex((one) => one.includes("Sentence 5.2")) + 1;
    const mouse = (kind: "press" | "drag" | "release", col: number, at: number): void => {
      const event = { kind, button: "left", col, row: at } as const;
      if (!clicked(event)) selection.mouse(event);
    };
    mouse("press", picture.text[row - 1]!.indexOf("Sentence") + 1, row);
    mouse("drag", from + 10, row + 4);
    await chat.rest();
    mouse("release", from + 10, row + 4);
    await chat.rest();
    expect(chat.seams.copied).toEqual([
      "Sentence 5.2 about the checkout.\n\nSentence 5.3 about the checkout.\n\nSentence 5.4 about the checkout.",
    ]);
    expect(chat.opened).toEqual([]);
  });

  it("a click on a row opens that job or that agent, and nothing while Omega asks", async () => {
    const chat = await open(columns, rows, current);
    const { text } = await chat.rest();
    const click = (words: string): void => {
      const row = text.findIndex((one) => one.slice(from).includes(words)) + 1;
      for (const kind of ["press", "release"] as const)
        expect(chat.api.now!.clicked({ kind, button: "left", col: from + 5, row })).toBe(true);
    };
    const [checkout, languages, , server] = jobs.jobs;
    click("languages");
    click("tax ");
    click("npm start");
    const tax = [...checkout!.agents()].find(({ name }) => name === "tax")!;
    expect(chat.opened).toEqual([
      languages!.open,
      { ...checkout!.open, agent: tax.id },
      server!.open,
    ]);
    chat.seams.asks = true;
    click("checkout");
    expect(chat.opened).toHaveLength(3);
  });
});

it("stays while a page stands in the place of the chat, says which job is open, and takes clicks and changes there", async () => {
  let now: SideNow = { jobs };
  const chat = await open(221, 61, () => now);
  const { from } = sideRoom(221, 61)!;
  const side = ({ text }: Picture): string =>
    text.map((row) => row.slice(from).trimEnd()).join("\n");
  now = { jobs, open: jobs.jobs[0]!.open };
  chat.draw("the page of checkout");
  const page = await chat.rest();
  expect(page.text[0]).toContain("the page of checkout");
  expect(side(page)).toMatch(/❯ checkout +1\/5 done\n[\s\S]+languages +1\/12 done\n/u);
  const row = page.text.findIndex((one) => one.slice(from).includes("languages")) + 1;
  for (const kind of ["press", "release"] as const)
    expect(chat.api.now!.clicked({ kind, button: "left", col: from + 5, row })).toBe(true);
  expect(chat.opened).toEqual([jobs.jobs[1]!.open]);
  // What waited for the wheel comes by itself, also here.
  chat.api.now!.wheelBy(1);
  now = { jobs: madeUpJobs("plan") };
  chat.draw("the page of checkout");
  await vi.waitFor(() => expect(side(chat.pictures.at(-1)!)).toContain("create the game"), {
    timeout: 2_000,
  });
  // A page as wide as the window keeps its words, and the list comes back behind it.
  chat.draw("wide ".repeat(40));
  expect(side(await chat.rest())).not.toContain("create the game");
  chat.draw(undefined);
  expect(side(await chat.rest())).toContain("create the game");
}, 30_000);

it.each([
  [199, 61],
  [221, 29],
  [120, 34],
])(
  "nothing stands there in a window of %i by %i, and the bar is in the last column",
  async (columns, rows) => {
    const [chat, alone] = [await open(columns, rows, current), await open(columns, rows)];
    chat.api.now!.scrollBy(12);
    alone.api.now!.scrollBy(12);
    const [here, there] = [await chat.rest(), await alone.rest()];
    expect(here).toEqual(there);
    expect(here.text.filter((row) => row.endsWith("\u2590")).length).toBe(
      columns < 200 ? rows - 5 : 0,
    );
    expect(here.text.join("\n")).not.toContain("agents working");
  },
  30_000,
);
