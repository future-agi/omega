// The model list acts on the row that the keys before Enter selected, also when many keys come in one read.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelPicker, filterModelRows } from "./ModelPicker.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { modelRowsForVendor } from "../model-catalog.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiModelOption } from "../types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const NAMES = ["alpha-one", "beta-two", "beta-three", "gamma-four"];
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ERASE = "\x7f";
const paste = (text: string): string => `\x1b[200~${text}\x1b[201~`;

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

describe("the provider list acts on the row that the keys before Enter selected", () => {
  const cases = keys.flatMap((sequence) => {
    const send = sequence.searches ? ["/", ...sequence.send] : sequence.send;
    return [
      { sequence, how: "in one write", writes: [send.join("")] },
      { sequence, how: "in writes faster than the screen", writes: send },
    ];
  });
  it.each(cases.map((item) => [item.sequence.name, item.how, item] as const))(
    "%s, %s",
    async (_keys, _how, { sequence, writes }) => {
      const pick = vi.fn<(name: string) => void>();
      const other = vi.fn<() => void>();
      const options = NAMES.map((vendor) => ({
        vendor,
        label: vendor,
        defaultModel: "m",
        configured: true,
        via: "connect" as const,
      }));
      const { stdin, lastFrame } = render(
        <ModelPicker theme={defaultTuiTheme} options={options} onSelect={pick} onCancel={other} />,
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("beta-three"));
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (const write of writes) stdin.write(write);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(pick.mock.calls.map(([name]) => name)).toEqual(sequence.picks);
      expect(other).not.toHaveBeenCalled();
    },
  );

  it("Backspace inside typed text corrects the filter", async () => {
    const options = [
      { vendor: "openai", label: "ABCDE", defaultModel: "gpt-5.5", configured: true },
    ];
    const view = render(
      <ModelPicker theme={defaultTuiTheme} options={options} onSelect={() => {}} />,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    view.stdin.write("/");
    view.stdin.write("abxy\x7f\x08cdz\x7fe");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("abcde"));
    view.stdin.write("\x7f\x7f\x08");
    await vi.waitFor(() => expect(view.lastFrame()).not.toContain("abc"));
    expect(view.lastFrame()).toContain("ab");
  });
});

describe("ModelPicker model list: keys that arrive in one read", () => {
  const google: readonly TuiModelOption[] = [
    {
      vendor: "google",
      label: "Google",
      defaultModel: "gemini-2.5-flash",
      configured: true,
      via: "connect",
    },
  ];
  const models = modelRowsForVendor("google", "gemini-2.5-flash").map((row) => row.id);
  const DOWN = "\u001b[B";
  async function openList() {
    const onSelectModel = vi.fn();
    const onCancel = vi.fn();
    const view = render(
      <ModelPicker
        theme={defaultTuiTheme}
        options={google}
        onSelect={() => {}}
        onSelectModel={onSelectModel}
        onCancel={onCancel}
      />,
    );
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("Google — pick a model"));
    return { ...view, onSelectModel, onCancel };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

  it.each([
    ["arrows and Enter", `${DOWN}${DOWN}\r`, 2],
    ["arrows both ways and Enter", `${DOWN}${DOWN}\u001b[A\r`, 1],
    ["Enter twice", `${DOWN}\r\r`, 1],
  ])("%s pick the row the arrows reached, once", async (_name, keys, row) => {
    const view = await openList();
    view.stdin.write(keys);
    await vi.waitFor(() => expect(view.onSelectModel).toHaveBeenCalled());
    await settle();
    expect(view.onSelectModel.mock.calls).toEqual([["google", models[row]]]);
  });

  it.each([
    ["typed", "/2.5-pro\r"],
    ["corrected", "/2.5-prx\u007fo\r"],
    ["pasted", "/\u001b[200~2.5-pro\u001b[201~\r"],
  ])("a filter %s in the same read as Enter picks from the filtered list", async (_name, keys) => {
    const view = await openList();
    view.stdin.write(keys);
    await vi.waitFor(() => expect(view.onSelectModel).toHaveBeenCalled());
    const picked = filterModelRows(modelRowsForVendor("google", "gemini-2.5-flash"), "2.5-pro")[0]!
      .id;
    expect(view.onSelectModel.mock.calls).toEqual([["google", picked]]);
  });

  it("text that is not a filter picks nothing, not even with its Enter", async () => {
    const view = await openList();
    view.stdin.write("2.5-pro\r");
    await settle();
    expect(view.onSelectModel).not.toHaveBeenCalled();
    expect(view.onCancel).not.toHaveBeenCalled();
  });

  it("Enter twice on a vendor opens its models and picks none of them", async () => {
    const onSelectModel = vi.fn();
    const view = render(
      <ModelPicker
        theme={defaultTuiTheme}
        options={google}
        onSelect={() => {}}
        onSelectModel={onSelectModel}
      />,
    );
    view.stdin.write("\r\r");
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("Google — pick a model"));
    await settle();
    expect(onSelectModel).not.toHaveBeenCalled();
  });
});
