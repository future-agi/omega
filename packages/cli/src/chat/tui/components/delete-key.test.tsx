/** The Delete key erases what stands behind the cursor, and Backspace what stands before it, as a terminal sends them. */
import { cleanup, render } from "ink-testing-library";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultTuiTheme } from "../theme.js";
import { applyComposerKey, Composer, type ComposerKey } from "./Composer.js";

afterEach(cleanup);

let draft = "";
function Box({ start }: { readonly start: string }) {
  const [value, setValue] = useState(start);
  draft = value;
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={() => {}}
      columns={80}
    />
  );
}

const key = (over: Partial<ComposerKey> & { readonly forwardDelete?: boolean }): ComposerKey => ({
  return: false,
  shift: false,
  backspace: false,
  delete: true,
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  ctrl: false,
  meta: false,
  escape: false,
  tab: false,
  ...over,
});
const press = (value: string, cursor: number, over: Parameters<typeof key>[0] = {}) =>
  applyComposerKey(
    { value, historyIndex: 0, cursor },
    "",
    key({ ...({ forwardDelete: true } as const), ...over }),
    [],
  );

describe("the Delete key", () => {
  it("takes one character behind the cursor, a whole pasted piece, or with Ctrl or Alt a word", () => {
    expect(press("abc", 1)).toMatchObject({ value: "ac", cursor: 1 });
    expect(press("a👩‍💻b", 1)).toMatchObject({ value: "ab", cursor: 1 });
    expect(press("a\nb", 1)).toMatchObject({ value: "ab", cursor: 1 });
    expect(press("abc", 3)).toMatchObject({ value: "abc", cursor: 3 });
    expect(press("", 0)).toMatchObject({ value: "", cursor: 0 });
    const piece = "[pasted 300 lines — sent in full]";
    expect(press(`a${piece}b`, 1)).toMatchObject({ value: "ab", cursor: 1 });
    expect(press("one two", 3, { ctrl: true })).toMatchObject({ value: "one", killed: " two" });
    expect(press("one two", 4, { meta: true })).toMatchObject({ value: "one ", killed: "two" });
  });

  it.each([
    ["Delete", "\x1b[3~", "one wo"],
    ["Ctrl+Delete", "\x1b[3;5~", "one "],
    ["Alt+Delete", "\x1b[3;3~", "one "],
    ["Backspace", "\x7f", "onetwo"],
    ["Alt+Backspace", "\x1b\x7f", "two"],
  ])("%s in the middle of a message, sent as a terminal sends it", async (_name, sent, left) => {
    const view = render(<Box start="" />);
    view.stdin.write("one two");
    await vi.waitFor(() => expect(draft).toBe("one two"));
    for (let step = 0; step < 3; step += 1) view.stdin.write("\x1b[D");
    view.stdin.write(sent);
    await vi.waitFor(() => expect(draft).toBe(left));
  });

  it("does nothing at the end of a message, and Backspace after it still erases", async () => {
    const view = render(<Box start="" />);
    view.stdin.write("abc");
    await vi.waitFor(() => expect(draft).toBe("abc"));
    view.stdin.write("\x1b[3~");
    view.stdin.write("\x7f");
    await vi.waitFor(() => expect(draft).toBe("ab"));
  });
});
