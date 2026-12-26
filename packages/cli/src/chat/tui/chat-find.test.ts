import { describe, expect, it } from "vitest";
import { ChatFind, type SearchedChat } from "./chat-find.js";
import type { DrawnRows, TextPoint } from "./drawn-text.js";
import { ChatScroll, RUNNING_ANSWER, type DrawnItem } from "./fullscreen-scroll.js";
import type { TuiMessage } from "./types.js";

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

/** A chat in which only a few messages are laid out, as in the real one. `drawn`: what stands on the screen of a message. */
function chatOf(
  texts: readonly (string | { readonly source: string; readonly drawn: string })[],
  around = 1,
) {
  const messages = texts.map(
    (text, at) =>
      ({
        id: `m${at}`,
        role: "assistant",
        text: typeof text === "string" ? text : text.source,
      }) as TuiMessage,
  );
  const drawnOf = (at: number): DrawnRows => {
    const text = texts[at]!;
    return (typeof text === "string" ? text : text.drawn)
      .split("\n")
      .map((line) => [{ x: 0, text: line, goesOn: false }]);
  };
  let at = texts.length - 1;
  const seen: {
    place: string | undefined;
    looked: string[];
    held: boolean;
    stayed: boolean | undefined;
  } = { place: undefined, looked: [], held: false, stayed: undefined };
  const chat: SearchedChat = {
    messages: () => messages,
    ids: () => [...messages.map(({ id }) => id), "running"],
    textOf: (id) => {
      const index = messages.findIndex((message) => message.id === id);
      return index >= 0 && Math.abs(index - at) <= around
        ? drawnOf(index)
        : id === "running"
          ? []
          : undefined;
    },
    lastSeen: () => ({ id: messages[at]!.id, row: 99 }),
    show: (id) => {
      at = messages.findIndex((message) => message.id === id);
      seen.looked.push(id);
      queueMicrotask(() => find.placed());
      return true;
    },
    remember: () => {
      const before = at;
      return () => {
        at = before;
      };
    },
    hold: (held, stays) => {
      seen.held = held;
      if (!held) seen.stayed = stays;
    },
    mark: (from: TextPoint | undefined, to: TextPoint | undefined) => {
      seen.place = from === undefined ? undefined : `${from.id}:${from.row}:${from.col}-${to!.col}`;
    },
  };
  const find = new ChatFind(chat);
  const type = async (words: string) => {
    find.type(words);
    await settle();
    return [find.snapshot().result, seen.place];
  };
  const go = async (up: boolean) => {
    find.next(up);
    await settle();
    return [find.snapshot().result, seen.place];
  };
  return { find, seen, type, go, at: () => at };
}

/** A chat that scrolls and is laid out as the real one. `rows`: what a message really draws, whatever height was expected. */
function scrollingChat(rows: readonly (readonly string[])[], view: number) {
  const messages = rows.map(
    (lines, at) =>
      ({ id: `m${at}`, role: "assistant", text: lines.filter(Boolean).join(" ") }) as TuiMessage,
  );
  const scroll = new ChatScroll(view);
  let drawn: DrawnItem[] = [];
  let top = 0;
  let isAsked = false;
  let place: TextPoint | undefined;
  const linesOf = (id: string): readonly string[] =>
    rows[messages.findIndex((message) => message.id === id)] ?? [];
  const frame = (): void => {
    scroll.setMessages(messages, 80, "compact");
    const { start, end, gap } = scroll.window();
    let height = 0;
    drawn = [];
    for (const { id } of messages.slice(start, end)) {
      drawn.push({ id, top: height, rows: linesOf(id).length });
      height += linesOf(id).length;
    }
    height += gap;
    drawn.push({ id: RUNNING_ANSWER, top: height, rows: 0 });
    top = scroll.layout(drawn, height, view, scroll.atEnd ? view : view - 1);
    if (find.isOpen) {
      scroll.hold(true);
      find.placed();
    }
    const next = scroll.window();
    if (next.start < start || next.end > end) draw();
  };
  const draw = (): void => {
    if (isAsked) return;
    isAsked = true;
    queueMicrotask(() => {
      isAsked = false;
      frame();
    });
  };
  const find = new ChatFind({
    messages: () => messages,
    ids: () => scroll.ids(),
    textOf: (id) =>
      scroll.drawnIds().includes(id)
        ? linesOf(id).map((text) => [{ x: 0, text, goesOn: false }])
        : undefined,
    lastSeen: () => scroll.pointAt(view - 1),
    show: (id, row) => {
      const isSeen = scroll.show(id, row);
      draw();
      return isSeen;
    },
    remember: () => {
      const back = scroll.remember();
      return () => {
        back();
        draw();
      };
    },
    hold: (held, stays) => {
      scroll.hold(held, stays);
      draw();
    },
    mark: (from) => {
      place = from;
    },
  });
  frame();
  /** The row of the window in which the place stands. The last one says what is below, when something is. */
  const rowOfPlace = (): number | undefined => {
    const item = drawn.find(({ id }) => id === place?.id);
    const row = item === undefined ? -1 : top + item.top + place!.row;
    return row >= 0 && row < (scroll.atEnd || scroll.isStill ? view : view - 1) ? row : undefined;
  };
  const rest = async (): Promise<void> => {
    for (let i = 0; i < 300; i += 1) await Promise.resolve();
  };
  return { find, scroll, draw, rest, rowOfPlace };
}

/** The same numbers every time. */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % below;
  };
}

describe("finding words in the chat", () => {
  it("every place it names is on the screen, also when messages are much higher than expected", async () => {
    const wrong: string[] = [];
    let count = 0;
    for (let chat = 0; chat < 100; chat += 1) {
      const number = numbers(chat + 1);
      const view = 6 + number(30);
      const { find, rest, rowOfPlace } = scrollingChat(
        Array.from({ length: 3 + number(25) }, () => {
          const isHigh = number(6) === 0;
          return Array.from({ length: 1 + number(isHigh ? 90 : 12) }, () =>
            number(9) === 0 ? "a pear" : number(3) === 0 ? "" : "an apple",
          );
        }),
        view,
      );
      find.open();
      await rest();
      find.type("pear");
      await rest();
      for (let step = 0; step < 14; step += 1) {
        const { result } = find.snapshot();
        if (result === "none") break;
        count += 1;
        if (rowOfPlace() === undefined) wrong.push(`chat ${chat}, step ${step}: ${result}`);
        find.next(step < 9);
        await rest();
      }
    }
    expect(count).toBeGreaterThan(700);
    expect(wrong).toEqual([]);
  });

  it("finds the place again when the old words go and new ones come in the same moment", async () => {
    const { find, rest, rowOfPlace } = scrollingChat(
      Array.from({ length: 30 }, (_, at) => [at === 3 ? "a pear" : "an apple", "", ""]),
      12,
    );
    find.open();
    find.type("pear");
    await rest();
    expect(rowOfPlace()).toBeDefined();
    find.type("");
    find.type("a pear");
    await rest();
    expect([find.snapshot().result, rowOfPlace() === undefined]).toEqual(["only", false]);
  });

  it("does not take the person back who scrolls on from a place that was found", async () => {
    const { find, scroll, draw, rest, rowOfPlace } = scrollingChat(
      ["a pear", ...Array.from({ length: 30 }, () => "an apple")].map((text) => [text, "", ""]),
      12,
    );
    find.open();
    find.type("pear");
    await rest();
    expect(rowOfPlace()).toBeDefined();
    scroll.scrollBy(-20);
    draw();
    await rest();
    expect(rowOfPlace()).toBeUndefined();
    find.next(true);
    await rest();
    expect([find.snapshot().result, rowOfPlace() === undefined]).toEqual(["only", false]);
  });

  it("takes the nearest place further up, then the next ones, and says where there are no more", async () => {
    const { find, type, go } = chatOf([
      "the pear",
      "one\na Pear and a pear",
      "nothing",
      "nothing",
      "nothing",
    ]);
    find.open();
    expect(await type("pear")).toEqual(["found", "m1:1:13-16"]);
    expect(await go(true)).toEqual(["found", "m1:1:2-5"]);
    expect(await go(true)).toEqual(["found", "m0:0:4-7"]);
    expect(await go(true)).toEqual(["top", "m0:0:4-7"]);
    expect(await go(false)).toEqual(["found", "m1:1:2-5"]);
    expect(await go(false)).toEqual(["found", "m1:1:13-16"]);
    expect(await go(false)).toEqual(["end", "m1:1:13-16"]);
  });

  it("goes on when a message holds the words but does not show them", async () => {
    const { find, seen, type } = chatOf([
      "the pear",
      { source: "a pear in a long output", drawn: "ran a command" },
      "nothing",
      "nothing",
      "nothing",
      "nothing",
    ]);
    find.open();
    expect(await type("pear")).toEqual(["found", "m0:0:4-7"]);
    expect(seen.looked[0]).toBe("m1");
  });

  it("does not draw a message that cannot hold them, and finds words with Markdown between them", async () => {
    const { find, seen, type } = chatOf([
      { source: "the **session** `cookie`", drawn: "the session cookie" },
      "apples",
      "apples",
      "apples",
      "apples",
      "apples",
    ]);
    find.open();
    expect(await type("session cookie")).toEqual(["only", "m0:0:4-17"]);
    expect(new Set(seen.looked)).toEqual(new Set(["m0"]));
  });

  it("looks further down when there is nothing above, and goes back when there is nothing at all", async () => {
    const { find, type, at } = chatOf(["one", "two", "three", "four", "five"]);
    find.open();
    expect(await type("three")).toEqual(["only", "m2:0:0-4"]);
    expect(await type("threex")).toEqual(["none", undefined]);
    expect(at()).toBe(4);
    expect(await type("")).toEqual(["nothing asked", undefined]);
  });

  it("holds the chat while it is open, and lets it go where the words were found", async () => {
    const { find, seen, type } = chatOf(["one", "two"]);
    find.open();
    expect(seen.held).toBe(true);
    await type("one");
    find.close();
    expect([seen.held, seen.stayed, seen.place, find.isOpen]).toEqual([
      false,
      true,
      undefined,
      false,
    ]);
    find.open();
    await type("nothing");
    find.close();
    expect(seen.stayed).toBe(false);
  });

  it("keeps the place when the running answer becomes a message", async () => {
    const { find, seen, type } = chatOf(["one", "two"]);
    find.open();
    await type("two");
    find.renamed("m1", "final");
    expect(seen.place).toBe("final:0:0-2");
  });

  it("says that there is one place only, until another one comes", async () => {
    const { find, type, go } = chatOf(["a pear and an apple", "an apple", "nothing"]);
    find.open();
    expect(await type("pear")).toEqual(["only", "m0:0:2-5"]);
    expect(await go(true)).toEqual(["only", "m0:0:2-5"]);
    expect(await go(false)).toEqual(["only", "m0:0:2-5"]);
    expect((await type("apple"))[0]).toBe("found");
  });

  it("says when only a folded part holds them", async () => {
    const { find, type } = chatOf([
      { source: "const pear = 1;", drawn: "12 more lines" },
      "nothing",
      "nothing",
    ]);
    find.open();
    expect(await type("pear")).toEqual(["folded", undefined]);
    expect(await type("pearx")).toEqual(["none", undefined]);
  });

  it("finds signs that are no letters", async () => {
    const { find, type } = chatOf(["a => b", "nothing", "nothing", "nothing"]);
    find.open();
    expect(await type("=>")).toEqual(["only", "m0:0:2-3"]);
  });
});
