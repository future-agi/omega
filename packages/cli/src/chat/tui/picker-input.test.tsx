import { afterEach, describe, expect, it, vi } from "vitest";
import { Text, useInput } from "ink";
import type { ReactElement } from "react";
import type { ChatSessionSummary } from "../session-controls.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { Configurator } from "./components/Configurator.js";
import { GatewayModelPicker } from "./components/GatewayModelPicker.js";
import { PickList } from "./components/PickList.js";
import { ResourceManager } from "./components/ResourceManager.js";
import { SessionPicker } from "./components/SessionPicker.js";
import { ToolsExplorerOverlay } from "./components/ToolsExplorerOverlay.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { KeepsPaste, usePasteForMessage, usePickerInput } from "./picker-input.js";
import { defaultTuiTheme as theme } from "./theme.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const NAMES = ["alpha-one", "beta-two", "beta-three", "gamma-four"];
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ERASE = "\x7f";
const paste = (text: string): string => `\x1b[200~${text}\x1b[201~`;

interface PickerCase {
  readonly name: string;
  /** Keys that open the search; undefined when the picker has no search. */
  readonly search?: string;
  readonly mount: (pick: (name: string) => void, other: () => void) => ReactElement;
}

const pickers: readonly PickerCase[] = [
  {
    name: "command palette",
    search: "",
    mount: (pick, other) => (
      <CommandPalette
        theme={theme}
        commands={NAMES.map((name) => ({ name: `/${name}`, summary: "", usage: `/${name}` }))}
        onSelect={(command) => pick(command.name.slice(1))}
        onCancel={other}
      />
    ),
  },
  {
    name: "list of models, plans and companies",
    search: "/",
    mount: (pick, other) => (
      <PickList
        theme={theme}
        title="Which one?"
        rows={NAMES.map((id) => ({ id, words: id }))}
        onPick={(id) => {
          pick(id);
          return "closed";
        }}
        onBack={other}
      />
    ),
  },
  {
    name: "gateway model picker",
    search: "",
    mount: (pick, other) => (
      <GatewayModelPicker
        theme={theme}
        models={NAMES.map((id) => ({ id, provider: "p" }))}
        onSelect={(model) => pick(model.id)}
        onCancel={other}
      />
    ),
  },
  {
    name: "session picker",
    search: "",
    mount: (pick, other) => (
      <SessionPicker
        theme={theme}
        sessions={NAMES.map(
          (id, nth): ChatSessionSummary => ({
            id,
            createdAt: "2026-06-01T10:00:00.000Z",
            updatedAt: `2026-06-01T10:0${9 - nth}:00.000Z`,
            turns: 1,
            current: false,
            title: id,
          }),
        )}
        now={Date.parse("2026-06-01T11:00:00.000Z")}
        columns={100}
        onResume={pick}
        onCancel={other}
      />
    ),
  },
  {
    name: "tool explorer",
    search: "",
    mount: (pick, other) => (
      <ToolsExplorerOverlay
        theme={theme}
        tools={NAMES.map((name) => ({
          id: name,
          name,
          connector: "",
          category: "",
          description: "",
        }))}
        onSelect={(tool) => pick(tool.name)}
        onClose={other}
      />
    ),
  },
  {
    name: "resource manager",
    search: "/",
    mount: (pick, other) => (
      <ResourceManager
        theme={theme}
        tabs={[{ id: "agents", label: "agents", items: NAMES.map((id) => ({ id, label: id })) }]}
        columns={100}
        rows={30}
        onAction={(_tab, item, action) => (action === "open" ? pick(item.id) : other())}
        onClose={other}
      />
    ),
  },
  {
    name: "live preview list",
    mount: (pick, other) => (
      <Configurator
        theme={theme}
        title="theme"
        options={NAMES.map((name) => ({ name, label: name }))}
        currentName={NAMES[0]!}
        onPreview={() => {}}
        onCommit={pick}
        onCancel={other}
      />
    ),
  },
];

/** What the keys pick. `searches`: the case needs a search. */
const keys: ReadonlyArray<{
  readonly name: string;
  readonly send: readonly string[];
  readonly picks: readonly string[];
  readonly searches: boolean;
}> = [
  { name: "↓ ↓ Enter", send: [DOWN, DOWN, ENTER], picks: ["beta-three"], searches: false },
  {
    name: "↓ ↓ ↓ ↑ Enter",
    send: [DOWN, DOWN, DOWN, UP, ENTER],
    picks: ["beta-three"],
    searches: false,
  },
  { name: "↓ Enter Enter", send: [DOWN, ENTER, ENTER], picks: ["beta-two"], searches: false },
  { name: "text, Enter", send: ["beta-th", ENTER], picks: ["beta-three"], searches: true },
  { name: "text, ↓, Enter", send: ["beta", DOWN, ENTER], picks: ["beta-three"], searches: true },
  {
    name: "text in two parts, Enter",
    send: ["beta", "-th", ENTER],
    picks: ["beta-three"],
    searches: true,
  },
  {
    name: "text, Backspace, Enter",
    send: ["beta-thx", ERASE, ENTER],
    picks: ["beta-three"],
    searches: true,
  },
  {
    name: "text, Backspace, ↓, Enter",
    send: ["beta-t", ERASE, ERASE, DOWN, ENTER],
    picks: ["beta-three"],
    searches: true,
  },
  { name: "paste, Enter", send: [paste("beta-th"), ENTER], picks: ["beta-three"], searches: true },
  {
    name: "a paste that ends with a line break",
    send: [paste("beta-th\r")],
    picks: [],
    searches: true,
  },
  { name: "text that matches nothing, Enter", send: ["zzzz", ENTER], picks: [], searches: true },
];

describe("a picker acts on the row that the keys before Enter selected", () => {
  const cases = pickers.flatMap((picker) =>
    keys
      .filter((sequence) => !sequence.searches || picker.search !== undefined)
      .flatMap((sequence) => {
        const send =
          sequence.searches && picker.search !== ""
            ? [picker.search!, ...sequence.send]
            : sequence.send;
        return [
          { picker, sequence, how: "in one write", writes: [send.join("")] },
          { picker, sequence, how: "in writes faster than the screen", writes: send },
        ];
      }),
  );
  it.each(cases.map((item) => [item.picker.name, item.sequence.name, item.how, item] as const))(
    "%s: %s, %s",
    async (_picker, _keys, _how, { picker, sequence, writes }) => {
      const pick = vi.fn<(name: string) => void>();
      const other = vi.fn<() => void>();
      const { stdin, lastFrame } = render(picker.mount(pick, other));
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("beta-three"));
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (const write of writes) stdin.write(write);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(pick.mock.calls.map(([name]) => name)).toEqual(sequence.picks);
      expect(other).not.toHaveBeenCalled();
    },
  );
});

describe("text with line breaks in it", () => {
  const listener = async (breaksAreText?: boolean) => {
    const keys: string[] = [];
    function Listener() {
      usePickerInput(
        (ch, key, pasted) => {
          const text = `${pasted ? "paste" : "text"} ${JSON.stringify(ch)}`;
          const named = key.return ? "Enter" : key.tab ? "Tab" : key.escape ? "Esc" : text;
          keys.push(key.ctrl ? `Ctrl-${ch}` : named);
        },
        breaksAreText === undefined ? {} : { breaksAreText: () => breaksAreText },
      );
      return <Text>ready</Text>;
    }
    const { stdin, lastFrame } = render(<Listener />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("ready"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { keys, write: (text: string) => stdin.write(text) };
  };
  const heard = async (
    breaksAreText: boolean | undefined,
    ...writes: readonly string[]
  ): Promise<string[]> => {
    const { keys, write } = await listener(breaksAreText);
    for (const text of writes) write(text);
    return keys;
  };

  it.each([[undefined], [false]])("is keys in a list (breaksAreText %s)", async (breaksAreText) => {
    expect(await heard(breaksAreText, "one\rtwo\r")).toEqual([
      'text "one"',
      "Enter",
      'text "two"',
      "Enter",
    ]);
  });

  it("is one paste while a line of text is open, with the break that follows it", async () => {
    expect(await heard(true, "one\rtw", "o", "\r", "three\r")).toEqual([
      'paste "one\\rtw"',
      'text "o"',
      'paste "three\\r"',
    ]);
  });

  it("keeps a Tab in front of Enter a Tab, and a Tab beside text a part of the text", async () => {
    expect(await heard(undefined, "\t\r", "\t\t", "\tab\r")).toEqual([
      "Tab",
      "Enter",
      "Tab",
      "Tab",
      'text "\\tab"',
      "Enter",
    ]);
  });

  it.each([
    ["Ctrl-C", ["ab\u0003cd\r"], ['text "ab"', "Ctrl-c"]],
    ["Ctrl-D in front", ["\u0004\r"], ["Ctrl-d"]],
    ["Ctrl-D and an arrow", ["\u0004\r\u001B[B\r"], ["Ctrl-d"]],
    ["Esc and Enter, which looks like Alt+Enter", ["\u001B\r"], ["Esc"]],
    ["Esc, Enter and text", ["\u001B\rab\r"], ["Esc"]],
    ["Esc and text", ["\u001Bno thanks\r"], []],
    ["Esc and Ctrl-C", ["\u001B\u0003\r"], ["Ctrl-c"]],
    ["two Escs and text", ["\u001B\u001Bno thanks\r"], ["Esc"]],
  ])("ends at a control key: %s", async (_name, writes, keys) => {
    expect(await heard(undefined, ...writes)).toEqual(keys);
  });

  it("takes text in front of a control key as text while a line is open, also with a break in it", async () => {
    expect(await heard(true, "ab\r\u0004")).toEqual(['paste "ab\\r"', "Ctrl-d"]);
  });

  it("listens again after the read that a control key ended", async () => {
    const { keys, write } = await listener();
    write("ab\u0004\r");
    await new Promise((resolve) => setImmediate(resolve));
    write("cd\r");
    expect(keys).toEqual(['text "ab"', "Ctrl-d", 'text "cd"', "Enter"]);
  });

  it("is text and Enter when the break is only at its end", async () => {
    expect(await heard(true, "one\r", "\r")).toEqual(['text "one"', "Enter", "Enter"]);
  });
});

describe("a paste into a page without a field", () => {
  const START = "\u001b[200~";
  const END = "\u001b[201~";
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

  it("goes to the message as one text, and no letter of it is a key of the page", async () => {
    const kept: string[] = [];
    const keys: string[] = [];
    function Page() {
      usePickerInput((ch, _key, pasted) => {
        if (pasted) return "for-message";
        keys.push(ch);
        return undefined;
      });
      return null;
    }
    function OwnHandler() {
      const isPaste = usePasteForMessage();
      useInput((input) => {
        if (!isPaste(input)) keys.push(`own ${input}`);
      });
      return null;
    }
    for (const screen of [<Page key="page" />, <OwnHandler key="own" />]) {
      const view = render(<KeepsPaste.Provider value={(text) => kept.push(text)}>{screen}</KeepsPaste.Provider>);
      await settle();
      for (const piece of [START, "kill\r\n\tit", END, "k"]) view.stdin.write(piece);
      await settle();
      view.unmount();
    }
    expect(kept).toEqual(["kill\n\tit", "kill\n\tit"]);
    expect(keys).toEqual(["k", "own k"]);
  });
});
