/**
 * The scrolling chat: how many of its messages are there at a time and what a scrolled picture costs in a long chat, the way back to its newest
 * row, and quiet sentences that stand together.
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
const work = vi.hoisted(() => ({ laidOut: 0, coloured: 0 }));
vi.mock("../markdown-format.js", async (original) => {
  const real = await original<typeof import("../markdown-format.js")>();
  return {
    ...real,
    withEvenGaps: (lines: readonly string[]) => ((work.laidOut += 1), real.withEvenGaps(lines)),
  };
});
vi.mock("../syntax-highlight.js", async (original) => {
  const real = await original<typeof import("../syntax-highlight.js")>();
  const highlightLines: typeof real.highlightLines = (lines, language) => (
    (work.coloured += 1), real.highlightLines(lines, language)
  );
  return { ...real, highlightLines };
});

import { Box, type DOMElement, render, renderToString, Text, useStdout } from "ink";
import { createRef, useRef } from "react";
import type { MouseButtonEvent } from "../mouse.js";
import type { WaysDown } from "../scroll-rows.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiMessage } from "../types.js";
import type { DrawnRows } from "../drawn-text.js";
import {
  captureTranscriptAnchor,
  detectPrependedHistoryCount,
  reconcileTranscriptAnchor,
  resolveTranscriptAnchorRow,
  useFullscreenTranscript,
  type FullscreenTranscript as Transcript,
} from "../use-fullscreen-transcript.js";
import {
  FullscreenTranscript,
  JumpToBottom,
  type JumpPill,
  jumpWords,
  selectModeStatusLabel,
} from "./FullscreenTranscript.js";
import { Kept } from "./markdown-kept.js";

afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

const plain = (picture: string): string => picture.replace(/\u001b\[[\d;:?]*[A-Za-z]/gu, "");
const nothing = (): void => {};

class Screen extends EventEmitter {
  readonly isTTY = true;
  writes = 0;
  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {
    super();
  }
  write = (): boolean => {
    this.writes += 1;
    return true;
  };
}

const [COLUMNS, ROWS] = [120, 36];

interface Api {
  now?: Transcript;
  paint?: () => void;
}

function Chat({ messages, api }: { readonly messages: readonly TuiMessage[]; readonly api: Api }) {
  const { paintPending } = useStdout();
  api.paint = paintPending;
  const [regionRef, boxRef, liveRef] = [
    useRef<DOMElement>(null),
    useRef<DOMElement>(null),
    useRef<DOMElement>(null),
  ];
  const waysDown = useRef<WaysDown>({ hasKeys: true, escStops: false, hasMouse: true });
  const chat = useFullscreenTranscript({
    enabled: true,
    messages,
    columns: COLUMNS,
    layoutKey: "",
    fallbackViewportRows: ROWS - 6,
    windowHeight: ROWS,
    boxRef,
    liveRef,
    theme: defaultTuiTheme,
    isRead: false,
    motion: "off",
    waysDown,
    copy: () => [],
    copySaid: nothing,
  });
  api.now = chat;
  return (
    <Box flexDirection="column" height={ROWS} width={COLUMNS}>
      <FullscreenTranscript
        theme={defaultTuiTheme}
        messages={chat.visible}
        gap={chat.gap}
        regionRef={regionRef}
        viewportRef={chat.viewportRef}
        contentRef={chat.contentRef}
        columns={COLUMNS}
      />
      <Box height={5} flexShrink={0}>
        <Text>below</Text>
      </Box>
    </Box>
  );
}

const answer = (at: number): string =>
  [
    `## Part ${at}`,
    "",
    `The handler number ${at} reads the **cookie** and checks \`session.age\` against the limit in the settings.`,
    "",
    "1. first it reads the file",
    "2. then it checks `src/login.ts`",
    "",
    "```ts",
    `export const part${at} = (token: string) => serialize(token);`,
    `const again${at} = part${at}("x");`,
    "```",
    "",
    "| a | b |",
    "| --- | --- |",
    `| ${at} | two |`,
    "",
    "That is all of it.",
    "",
    "And a last line.",
  ].join("\n");
/** 500 messages, and more than 5,000 lines in them. */
const LONG_CHAT: readonly TuiMessage[] = Array.from(
  { length: 500 },
  (_, at): TuiMessage =>
    at % 2 === 0
      ? { id: `m${at}`, role: "user", text: `question ${at}\nand a second line of it` }
      : { id: `m${at}`, role: "assistant", text: answer(at) },
);

async function open(messages: readonly TuiMessage[]) {
  const stdout = new Screen(COLUMNS, ROWS);
  const api: Api = {};
  const instance = render(<Chat messages={messages} api={api} />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    patchConsole: false,
    maxFps: 0,
  });
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
  });
  const settled = async (): Promise<void> => {
    for (let still = 0; still < 3; ) {
      const before = stdout.writes;
      await new Promise((resolve) => setTimeout(resolve, 5));
      api.paint?.();
      still = stdout.writes === before ? still + 1 : 0;
    }
  };
  await settled();
  /** One step of the wheel, from the call to the picture that was written, in ms; undefined when none was. */
  const step = async (rows: number): Promise<number | undefined> => {
    const { writes } = stdout;
    const began = performance.now();
    api.now!.scrollBy(rows);
    await Promise.resolve();
    api.paint?.();
    const took = performance.now() - began;
    if (stdout.writes > writes) return took;
    await settled();
    return undefined;
  };
  const mounted = (): number =>
    (api.now!.contentRef.current?.childNodes ?? []).filter((node) => node.nodeName === "ink-box")
      .length;
  return { api, step, settled, mounted };
}

describe("a chat of 500 messages and more than 5,000 lines", () => {
  it("has only the messages around the window, wherever one reads", async () => {
    expect(
      LONG_CHAT.reduce((lines, { text }) => lines + text.split("\n").length, 0),
    ).toBeGreaterThan(5_000);
    const { api, settled, mounted } = await open(LONG_CHAT);
    expect(mounted()).toBeLessThan(30);
    for (const rows of [900, 900, 900, -400]) {
      api.now!.scrollBy(rows);
      await settled();
      expect(api.now!.atEnd()).toBe(false);
      expect(mounted()).toBeLessThan(30);
    }
  }, 60_000);

  it("takes no message apart again that was on the screen before", async () => {
    const { step, settled } = await open(LONG_CHAT);
    for (let at = 0; at < 60; at += 1) await step(6);
    await settled();
    Object.assign(work, { laidOut: 0, coloured: 0 });
    // The way back and up again: messages leave the window and come back.
    for (const rows of [-6, 6]) for (let at = 0; at < 50; at += 1) await step(rows);
    await settled();
    expect(work).toEqual({ laidOut: 0, coloured: 0 });
  }, 60_000);

  it("writes a scrolled picture in less than 5 ms", async () => {
    const { step } = await open(LONG_CHAT);
    for (let at = 0; at < 60; at += 1) await step(3);
    // Another program can take the processor for a moment, so the middle one of a round counts, and the quickest of the rounds.
    const middles: number[] = [];
    for (let round = 0; round < 5 && !middles.some((ms) => ms < 5); round += 1) {
      const times: number[] = [];
      for (let at = 0; at < 60; at += 1)
        times.push((await step(round % 2 === 0 ? 3 : -3)) ?? Number.NaN);
      const written = times.filter((ms) => !Number.isNaN(ms)).sort((a, b) => a - b);
      expect(written.length).toBeGreaterThan(40);
      middles.push(written[written.length >> 1]!);
    }
    expect(Math.min(...middles)).toBeLessThan(5);
  }, 60_000);
});

describe("what was worked out from a text", () => {
  it("is kept until so many characters came after it, and what was asked for last stays longest", () => {
    const seen: string[] = [];
    const kept = new Kept((text, about) => {
      seen.push(`${about}:${text}`);
      return text.toUpperCase();
    }, 12);
    expect([kept.of("aaaa"), kept.of("bbbb"), kept.of("aaaa")]).toEqual(["AAAA", "BBBB", "AAAA"]);
    expect(seen).toEqual([":aaaa", ":bbbb"]);
    kept.of("cccc"); // the b goes, a was asked for after it
    kept.of("aaaa");
    kept.of("bbbb");
    expect(seen).toEqual([":aaaa", ":bbbb", ":cccc", ":bbbb"]);
    expect(kept.of("aaaa", "ts")).toBe("AAAA");
    expect(seen.at(-1)).toBe("ts:aaaa");
    kept.of("x".repeat(40)); // longer than all that is kept: it pushes nothing out
    expect(kept.size).toBeGreaterThan(0);
  });
});

describe("the way back to the newest row", () => {
  const click = (kind: MouseButtonEvent["kind"], col: number, row: number): MouseButtonEvent => ({
    kind,
    button: "left",
    col,
    row,
  });

  function Page({
    isUp,
    hasNew = false,
    onJump,
    pill,
    columns = 80,
  }: {
    readonly isUp: boolean;
    readonly hasNew?: boolean;
    readonly onJump: () => void;
    readonly pill?: React.RefObject<JumpPill | null>;
    readonly columns?: number;
  }) {
    return (
      <Box flexDirection="column" width={columns}>
        <Text>the last row</Text>
        <JumpToBottom
          theme={defaultTuiTheme}
          isUp={isUp}
          hasNewBelow={() => hasNew}
          columns={columns}
          onScrollToBottom={onJump}
          pillRef={pill}
        />
        <Box marginTop={1}>
          <Text>the message box</Text>
        </Box>
      </Box>
    );
  }
  type Seen = { readonly isUp: boolean; readonly hasNew?: boolean };
  async function pageOf(first: Seen) {
    const [onJump, pill, stdout] = [vi.fn(), createRef<JumpPill>(), new Screen(80, 24)];
    let picture = "";
    const instance = render(<Page {...first} onJump={onJump} pill={pill} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
      debug: true,
    });
    stdout.write = ((chunk: string) => {
      picture = chunk;
      return true;
    }) as unknown as typeof stdout.write;
    cleanups.push(() => {
      instance.unmount();
      instance.cleanup();
    });
    const show = (next: Seen): readonly string[] => {
      instance.rerender(<Page {...next} onJump={onJump} pill={pill} />);
      return plain(picture)
        .split("\n")
        .map((row) => row.trimEnd());
    };
    return { onJump, pill, show };
  }

  it("is there only while one reads further up, says when something new came, and moves no row", async () => {
    const { show } = await pageOf({ isUp: false });
    const rows = (words: string): readonly unknown[] => [
      "the last row",
      words === "" ? "" : expect.stringMatching(new RegExp(`^ +${words}$`, "u")),
      "the message box",
    ];
    expect(show({ isUp: false }).slice(0, 3)).toEqual(rows(""));
    expect(show({ isUp: true }).slice(0, 3)).toEqual(rows("↓ Jump to bottom \\(End\\)"));
    expect(show({ isUp: true, hasNew: true }).slice(0, 3)).toEqual(
      rows("↓ New messages · Jump to bottom \\(End\\)"),
    );
    expect(show({ isUp: false }).slice(0, 3)).toEqual(rows(""));
    expect(show({ isUp: true }).slice(0, 3)).toEqual(rows("↓ Jump to bottom \\(End\\)"));
  });

  it("is not there while the last rows are marked: the chat stands still then, and nothing is out of sight", async () => {
    const box = (top: number, height: number) => ({
      current: {
        yogaNode: { getComputedTop: () => top, getComputedHeight: () => height },
      } as unknown as DOMElement,
    });
    const drawn = async (top: number): Promise<string> => {
      const stdout = new Screen(80, 24);
      let picture = "";
      stdout.write = ((chunk: string) => {
        picture = chunk;
        return true;
      }) as unknown as typeof stdout.write;
      const instance = render(
        <Box flexDirection="column" width={80}>
          <JumpToBottom
            theme={defaultTuiTheme}
            isUp
            hasNewBelow={() => true}
            columns={80}
            onScrollToBottom={nothing}
            viewportRef={box(0, 20)}
            contentRef={box(top, 100)}
          />
          <Box marginTop={1}>
            <Text>the message box</Text>
          </Box>
        </Box>,
        { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, debug: true },
      );
      cleanups.push(() => {
        instance.unmount();
        instance.cleanup();
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return plain(picture);
    };
    expect(await drawn(-80)).not.toContain("↓"); // the last row of the column is the last row of the window
    expect(await drawn(-79)).toContain("↓ New messages");
  });

  it("goes there when it is clicked, and for nothing beside it", async () => {
    const { show, pill, onJump } = await pageOf({ isUp: false });
    const at = show({ isUp: true })[1]!.indexOf("↓") + 1;
    for (const [col, row] of [
      [at, 1],
      [at, 3],
      [2, 2],
      [at + 40, 2],
    ] as const) {
      expect(pill.current!.clicked(click("press", col, row))).toBe(false);
      expect(pill.current!.clicked(click("release", col, row))).toBe(false);
    }
    // Pressed on it and let go elsewhere is no click, as with every button.
    expect(pill.current!.clicked(click("press", at, 2))).toBe(true);
    expect(pill.current!.clicked(click("release", at, 9))).toBe(true);
    expect(onJump).not.toHaveBeenCalled();
    expect(pill.current!.clicked({ ...click("press", at, 2), button: "right" })).toBe(false);
    expect(pill.current!.clicked(click("press", at, 2))).toBe(true);
    expect(pill.current!.clicked(click("release", at + 3, 2))).toBe(true);
    expect(onJump).toHaveBeenCalledTimes(1);
    show({ isUp: false });
    expect(pill.current!.clicked(click("press", at, 2))).toBe(false);
  });

  it("is one row in every window", () => {
    for (const columns of [20, 30, 40, 60, 80, 120, 221])
      for (const hasNew of [false, true]) {
        const words = jumpWords(hasNew, columns - 8);
        expect(words.startsWith("↓")).toBe(true);
        expect(words.length).toBeLessThanOrEqual(columns - 8);
        const picture = renderToString(
          <Page isUp hasNew={hasNew} onJump={nothing} columns={columns} />,
          {
            columns,
          },
        );
        expect(plain(picture).split("\n")).toHaveLength(3);
        expect(plain(picture).split("\n")[1]).toMatch(
          hasNew ? /^ *↓ New[^\n]*$/u : /^ *↓ [^\n]*\) *$/u,
        );
      }
  });
});

describe("quiet sentences of Omega", () => {
  const drawn = (messages: readonly TuiMessage[]): readonly string[] => {
    const none = createRef<DOMElement>();
    const picture = renderToString(
      <Box height={20} width={80}>
        <FullscreenTranscript
          theme={defaultTuiTheme}
          messages={messages}
          gap={0}
          regionRef={none}
          viewportRef={none}
          contentRef={none}
          columns={80}
        />
      </Box>,
      { columns: 80 },
    );
    return plain(picture)
      .split("\n")
      .map((row) => row.trim());
  };
  const notice = (id: string, text: string): TuiMessage => ({ id, role: "system", text });

  it("stand without an empty row between them, and apart from everything else", () => {
    const rows = drawn([
      notice("sys-1", "The first setting is not known."),
      notice("sys-2", "The second one is not used."),
      { id: "a1", role: "assistant", text: "Here is the answer." },
      notice("sys-3", "The third one is late."),
    ])
      .join("\n")
      .trim()
      .split("\n");
    expect(rows).toEqual([
      expect.stringContaining("The first setting"),
      expect.stringContaining("The second one"),
      "",
      "Here is the answer.",
      "",
      expect.stringContaining("The third one"),
    ]);
  });
});

describe("content-addressed TranscriptAnchor stability (resize reflow & history prepend)", () => {
  const m = (id: string, role: "user" | "assistant", text: string): TuiMessage => ({ id, role, text });

  it("keeps the exact logical paragraph anchored across terminal width resize reflows", () => {
    const wideRows: DrawnRows = [
      [{ x: 0, text: "Alpha intro paragraph stays at the top.", goesOn: false }],
      [{ x: 0, text: "Target benchmark paragraph with latency metrics p99=12ms.", goesOn: false }],
      [{ x: 0, text: "Closing summary line.", goesOn: false }],
    ];
    const anchor = captureTranscriptAnchor("m-2", 1, wideRows);
    expect(anchor.messageId).toBe("m-2");
    expect(anchor.logicalLineOffset).toBe(1);
    expect(anchor.lineHint).toContain("Target benchmark paragraph");

    const narrowRows: DrawnRows = [
      [{ x: 0, text: "Alpha intro", goesOn: true }],
      [{ x: 0, text: "paragraph stays", goesOn: true }],
      [{ x: 0, text: "at the top.", goesOn: false }],
      [{ x: 0, text: "Target benchmark paragraph", goesOn: true }],
      [{ x: 0, text: "with latency metrics p99=12ms.", goesOn: false }],
      [{ x: 0, text: "Closing summary line.", goesOn: false }],
    ];
    expect(resolveTranscriptAnchorRow(anchor, narrowRows)).toBe(3);
    expect(resolveTranscriptAnchorRow(anchor, wideRows)).toBe(1);
  });

  it("detects history prepends and preserves (messageId, logicalLineOffset) without jumping", () => {
    const initial: readonly TuiMessage[] = [
      m("m-10", "user", "Explain scroll anchors"),
      m("m-11", "assistant", "Line 0\nLine 1\nLine 2"),
      m("m-12", "user", "Follow up"),
    ];
    const prepended: readonly TuiMessage[] = [
      m("m-01", "user", "Earlier turn 1"),
      m("m-02", "assistant", "Earlier reply 1"),
      m("m-03", "user", "Earlier turn 2"),
      ...initial,
    ];
    expect(detectPrependedHistoryCount(initial, prepended)).toBe(3);
    expect(detectPrependedHistoryCount(initial, [...initial, m("m-13", "assistant", "New reply")])).toBe(0);

    const anchor = captureTranscriptAnchor("m-11", 1, undefined, initial[1]!.text);
    expect(reconcileTranscriptAnchor(anchor, initial, prepended)).toEqual(anchor);

    const rewound = [prepended[0]!, prepended[1]!, initial[0]!];
    const fallback = reconcileTranscriptAnchor(anchor, prepended, rewound);
    expect(fallback?.messageId).toBe("m-10");
    expect(fallback?.logicalLineOffset).toBe(0);
  });
});

describe("per-cell inline disclosure & Select Mode banner", () => {
  function DisclosureChat({
    messages,
    api,
    selectModeOverride,
  }: {
    readonly messages: readonly TuiMessage[];
    readonly api: Api;
    readonly selectModeOverride?: "off" | "cursor" | "visual" | "visual-line";
  }) {
    const [regionRef, boxRef, liveRef] = [
      useRef<DOMElement>(null),
      useRef<DOMElement>(null),
      useRef<DOMElement>(null),
    ];
    const waysDown = useRef<WaysDown>({ hasKeys: true, escStops: false, hasMouse: true });
    const chat = useFullscreenTranscript({
      enabled: true,
      messages,
      columns: 80,
      layoutKey: "",
      fallbackViewportRows: 18,
      windowHeight: 24,
      boxRef,
      liveRef,
      theme: defaultTuiTheme,
      isRead: false,
      motion: "off",
      waysDown,
      copy: () => ["Copied"],
      copySaid: nothing,
    });
    api.now = chat;
    return (
      <Box flexDirection="column" height={24} width={80}>
        <FullscreenTranscript
          theme={defaultTuiTheme}
          messages={chat.visible}
          gap={chat.gap}
          regionRef={regionRef}
          viewportRef={chat.viewportRef}
          contentRef={chat.contentRef}
          columns={80}
          outputMax={2}
          expandedPartIds={chat.expandedPartIds}
          togglePartExpanded={chat.togglePartExpanded}
          selectMode={selectModeOverride ?? chat.selectMode.mode()}
        />
        <Box ref={liveRef} />
        <Box ref={boxRef}>
          <Text>composer</Text>
        </Box>
      </Box>
    );
  }

  it("toggles per-cell inline disclosure independently via expandedPartIds", async () => {
    const longOutput = Array.from({ length: 12 }, (_, i) => `tool-out-line-${i + 1}`).join("\n");
    const messages: readonly TuiMessage[] = [
      {
        id: "tool-1",
        role: "tool",
        text: "",
        tool: { name: "bash", summary: "run tests", state: "ok", output: longOutput },
      },
      {
        id: "tool-2",
        role: "tool",
        text: "",
        tool: { name: "bash", summary: "check build", state: "ok", output: "build-1\nbuild-2\nbuild-3\nbuild-4" },
      },
    ];
    const api: Api = {};
    const stdout = new Screen(80, 24);
    let picture = "";
    stdout.write = ((chunk: string) => {
      picture = chunk;
      return true;
    }) as unknown as typeof stdout.write;
    const instance = render(<DisclosureChat messages={messages} api={api} />, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
      debug: true,
    });
    cleanups.push(() => {
      instance.unmount();
      instance.cleanup();
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(api.now?.isPartExpanded("tool-1")).toBe(false);
    expect(api.now?.isPartExpanded("tool-2")).toBe(false);

    api.now?.togglePartExpanded("tool-1");
    await new Promise((r) => setTimeout(r, 30));
    expect(api.now?.isPartExpanded("tool-1")).toBe(true);
    expect(api.now?.isPartExpanded("tool-2")).toBe(false);
    expect(plain(picture)).toContain("tool-out-line-12");

    api.now?.togglePartExpanded("tool-1");
    await new Promise((r) => setTimeout(r, 30));
    expect(api.now?.isPartExpanded("tool-1")).toBe(false);
  });

  it("renders a concise Select Mode banner only when Select Mode is active", () => {
    expect(selectModeStatusLabel("visual", 80)).toContain("VISUAL");
    expect(selectModeStatusLabel("visual", 80)).toContain("y yank");
    expect(selectModeStatusLabel("visual-line", 80)).toContain("VISUAL LINE");
    expect(selectModeStatusLabel("cursor", 24)).toContain("SELECT");

    const none = createRef<DOMElement>();
    const messages: readonly TuiMessage[] = [{ id: "a1", role: "assistant", text: "hello" }];
    const offOut = plain(
      renderToString(
        <Box height={12} width={80}>
          <FullscreenTranscript
            theme={defaultTuiTheme}
            messages={messages}
            gap={0}
            regionRef={none}
            viewportRef={none}
            contentRef={none}
            columns={80}
            selectMode="off"
          />
        </Box>,
        { columns: 80 },
      ),
    );
    expect(offOut).not.toContain("y yank");

    const onOut = plain(
      renderToString(
        <Box height={12} width={80}>
          <FullscreenTranscript
            theme={defaultTuiTheme}
            messages={messages}
            gap={0}
            regionRef={none}
            viewportRef={none}
            contentRef={none}
            columns={80}
            selectMode="visual"
          />
        </Box>,
        { columns: 80 },
      ),
    );
    expect(onOut).toContain("VISUAL");
    expect(onOut).toContain("y yank");
  });
});
