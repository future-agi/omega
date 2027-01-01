import { messageBoxNote } from "../message-box.test-helper.js";
/** A key in the message box is not drawn, whatever is done with it there. The text that is sent holds it. */
import { useState } from "react";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { defaultTuiTheme } from "../theme.js";
import { Composer } from "./Composer.js";

const BODY = "aB3dE5gH7jK9".repeat(4);
const KEY = `sk-proj-${BODY}`;

function box(columns: number, history: readonly string[] = []) {
  const sent: string[] = [];
  function Harness() {
    const [value, setValue] = useState("");
    return (
      <Composer
        theme={defaultTuiTheme}
        columns={columns}
        value={value}
        history={history}
        onChange={setValue}
        onSubmit={(text) => {
          sent.push(text);
          setValue("");
        }}
        placeholder="type here"
      />
    );
  }
  const { stdin, frames, lastFrame } = render(<Harness />);
  return { stdin, sent, frames, frame: () => lastFrame() ?? "" };
}

describe("a key in the message box", () => {
  it("is never drawn, in one go, in two pieces and out of the history, and is sent whole", async () => {
    const { stdin, sent, frames, frame } = box(90, [`use ${KEY}`]);
    stdin.write(KEY);
    await vi.waitFor(() => expect(frame()).toMatch(/^ *❯ sk-••••••[▍ ]· looks like a key/mu));
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual([KEY]));
    stdin.write(`use ${KEY.slice(0, 20)}`);
    await vi.waitFor(() => expect(frame()).toContain("use sk-••••••"));
    stdin.write(KEY.slice(20));
    stdin.write(" for the shop");
    await vi.waitFor(() => expect(frame()).toContain("use sk-•••••• for the shop"));
    expect(messageBoxNote(frame())).toBe("looks like a key");
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toBe(`use ${KEY} for the shop`);
    stdin.write("\u001b[A");
    await vi.waitFor(() =>
      expect(frame()).toMatch(/^ *❯ use sk-••••••[▍ ]· looks like a key/mu),
    );
    stdin.write("\u001b[D\u001b[D");
    stdin.write("\r");
    await vi.waitFor(() => expect(sent[2]).toBe(`use ${KEY}`));
    expect(frames.join("\n")).not.toContain(BODY.slice(0, 3));
  });

  it("is named in the row below a narrow box", async () => {
    const { stdin, frame } = box(26);
    stdin.write(KEY);
    await vi.waitFor(() => expect(frame()).toContain("sk-••••••"));
    expect(messageBoxNote(frame())).toBe("looks like a key");
  });
});
