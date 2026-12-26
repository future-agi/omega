/** `@cart` in the input line finds src/cart.js: the rows come beside those of the open folder, and nothing waits for them. */
import { useState } from "react";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { FoundPaths } from "../../project-files.js";
import { defaultTuiTheme } from "../theme.js";
import { Composer } from "./Composer.js";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function chat(findPaths: (query: string) => Promise<FoundPaths>) {
  const sent: string[] = [];
  function Harness() {
    const [value, setValue] = useState("");
    return (
      <Composer
        theme={defaultTuiTheme}
        value={value}
        onChange={setValue}
        onSubmit={(text) => {
          sent.push(text);
          setValue("");
        }}
        listPathEntries={async (dir) => (dir === "." ? [{ name: "src", kind: "directory" }] : [])}
        findPaths={findPaths}
        placeholder="type here"
      />
    );
  }
  const { stdin, lastFrame } = render(<Harness />);
  return { stdin, sent, frame: () => lastFrame() ?? "" };
}
const file = (name: string) => ({ name, kind: "file" as const });
const all = (...names: string[]): FoundPaths => ({
  entries: names.map(file),
  complete: true,
  all: true,
});

describe("@ and the letters of a file", () => {
  it("offers files of the whole project, and Tab puts the first one in", async () => {
    const { stdin, frame } = chat(async (query) =>
      query === "cart" ? all("src/cart.js", "test/cart.test.js") : all(),
    );
    stdin.write("look at @cart");
    await vi.waitFor(() => expect(frame()).toContain("@test/cart.test.js"));
    stdin.write("\t");
    await vi.waitFor(() => expect(frame()).toContain("look at @src/cart.js "));
    expect(frame()).not.toContain("@test/cart.test.js");
  });

  it("Enter sends the words while the menu has only just come, and takes the file later", async () => {
    const { stdin, sent, frame } = chat(async () => all("src/johnson.ts"));
    stdin.write("ask @john");
    await vi.waitFor(() => expect(frame()).toContain("@src/johnson.ts"));
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["ask @john"]));
    stdin.write("read @john");
    await vi.waitFor(() => expect(frame()).toContain("@src/johnson.ts"));
    await pause(350);
    stdin.write("\r");
    await vi.waitFor(() => expect(frame()).toContain("read @src/johnson.ts "));
    expect(sent).toHaveLength(1);
  });

  it("rows of the open folder stand first, and the lines of a file stay behind its name", async () => {
    const { stdin, frame } = chat(async () => all("docs/srt.md", "src/cart.js"));
    stdin.write("@sr");
    await vi.waitFor(() => expect(frame()).toContain("@docs/srt.md"));
    expect(frame().indexOf("@src/")).toBeLessThan(frame().indexOf("@docs/srt.md"));
    stdin.write("\u0015@cart.js:3");
    await vi.waitFor(() => expect(frame()).toContain("@src/cart.js:3"));
  });

  it("asks on while the project is still being read, and shows what is there meanwhile", async () => {
    const answers: FoundPaths[] = [
      { entries: [file("cart.js")], complete: false, all: false },
      all("cart.js", "deep/cart.ts"),
    ];
    const { stdin, frame } = chat(async () => {
      await pause(60);
      return answers.shift() ?? all("cart.js", "deep/cart.ts");
    });
    stdin.write("@cart");
    await vi.waitFor(() => expect(frame()).toContain("@cart.js"));
    await vi.waitFor(() => expect(frame()).toContain("@deep/cart.ts"));
  });

  it("an answer for other letters is not shown, and Enter without a file sends the words", async () => {
    let late = (_found: FoundPaths): void => undefined;
    const { stdin, sent, frame } = chat((query) =>
      query === "maria"
        ? Promise.resolve(all())
        : new Promise((resolve) => {
            late = resolve;
          }),
    );
    stdin.write("ask @m");
    await pause(60);
    stdin.write("aria");
    await pause(60);
    late(all("src/main.ts"));
    await pause(60);
    expect(frame()).not.toContain("main.ts");
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["ask @maria"]));
  });

  it("says below the line when there is no such file, or when not everything was searched", async () => {
    const { stdin, frame } = chat(async (query) => ({
      entries: [],
      complete: true,
      all: query !== "far",
    }));
    stdin.write("ask @maria");
    await vi.waitFor(() =>
      expect(frame()).toContain("no file to attach for @maria · it is sent as you typed it"),
    );
    stdin.write(" now");
    await vi.waitFor(() => expect(frame()).not.toContain("no file to attach"));
    stdin.write(" @far");
    await vi.waitFor(() =>
      expect(frame()).toContain("nothing found for @far, but not every folder was searched"),
    );
  });
});
