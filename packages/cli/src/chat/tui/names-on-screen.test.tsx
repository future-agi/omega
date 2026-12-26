/** A name from the disk gives the terminal no orders, wherever the full-screen chat draws it, and a `?` shows that something was taken out. */
import { render } from "ink-testing-library";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { draftOnScreen, nameOnScreen } from "../terminal-text-sanitizer.js";
import { Composer } from "./components/Composer.js";
import { shortWorkspacePath, workspaceStatusLabel } from "./components/StatusBar.js";
import { defaultTuiTheme } from "./theme.js";

const ESC = "\u001b";
const SHORT = "a\u009d52;c;aGFjaw==\u009cb"; // an order of one letter, which ends with one of one letter
const LONG = `a${ESC}]52;c;aGFjaw==\u0007b`; // the same with ESC
const NAMES = [
  SHORT,
  LONG,
  "a\u009b31mb",
  "a\u0090q\u009cb",
  "a\u0085b",
  "a\u007fb",
  "a\u202egnp.b",
  "a\u2066b\u2069",
];
/** Whatever a terminal obeys, but for the colours and links that Omega writes. */
const ORDERS =
  /[\u0000-\u0009\u000b-\u001a\u001c-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|\u001b(?!\[[\d;:]*m)/u;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("names on the screen", () => {
  it.each(NAMES)("%j gives no order", (name) => {
    expect(nameOnScreen(name)).not.toMatch(ORDERS);
    expect(nameOnScreen(name)).toContain("?");
    expect(draftOnScreen(name)).toHaveLength(name.length);
  });

  it("other names stand as they are, also those with a mark for writing from the right", () => {
    for (const name of [
      "src/a.ts",
      "Übung ä.md",
      "\u200eWhatsApp Image 1.jpg",
      "\u05e9\u05dc\u05d5\u05dd\u200f.txt",
      "日本語.md",
    ])
      expect(nameOnScreen(name)).toBe(name);
    expect(draftOnScreen("two\nlines\tand a tab")).toBe("two\nlines\tand a tab");
  });

  it.each([SHORT, "a\u009b31mb", "a\u202egnp.b"])(
    "%j: in the list behind @ and in the box, and it is sent as it is",
    async (name) => {
      const sent: string[] = [];
      function Box() {
        const [value, setValue] = useState("");
        return (
          <Composer
            theme={defaultTuiTheme}
            value={value}
            onChange={setValue}
            onSubmit={(text) => sent.push(text)}
            listPathEntries={async () => [{ name, kind: "file" }]}
            placeholder="type here"
          />
        );
      }
      const { stdin, lastFrame } = render(<Box />);
      stdin.write("read @a");
      await vi.waitFor(() => expect(lastFrame()).toContain(`@${nameOnScreen(name)}`));
      expect(lastFrame()).not.toMatch(ORDERS);
      stdin.write("\t");
      await vi.waitFor(() => expect(lastFrame()).toContain(`read @${nameOnScreen(name)} `));
      expect(lastFrame()).not.toMatch(ORDERS);
      await pause(60);
      stdin.write("\r");
      await vi.waitFor(() => expect(sent).toEqual([`read @${name} `]));
    },
  );

  it("the folder and the branch in the rows at the bottom", () => {
    const { folder, branch } = workspaceStatusLabel({
      workspacePath: `/work/${SHORT}`,
      branch: "fix\u009b2J",
    });
    expect([folder, branch]).toEqual(["a?52;c;aGFjaw==?b", "fix?2J"]);
    expect(shortWorkspacePath(`/work/${SHORT}`)).not.toMatch(ORDERS);
  });
});
