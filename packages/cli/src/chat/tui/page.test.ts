import { describe, expect, it } from "vitest";
import { inRows, placeholderIn, unmarkedTools, withoutLooseSpace } from "./page.js";

describe("inRows", () => {
  it("breaks between words, and no row begins with the space that stood there", () => {
    expect(inRows("It asks before it edits files and before most commands", 20)).toBe(
      "It asks before it\nedits files and\nbefore most commands",
    );
    expect(inRows("one two", 7)).toBe("one two");
  });

  it("keeps the lines and the blanks of the person", () => {
    expect(inRows("for (;;) {\n    a  b\n}", 40)).toBe("for (;;) {\n    a  b\n}");
  });

  it("counts wide letters as two cells and leaves a word that is longer than a row to Ink", () => {
    expect(inRows("ab 結帳這麼慢 cd", 10)).toBe("ab\n結帳這麼慢\ncd");
    const address = `https://example.com/${"a".repeat(30)}`;
    expect(inRows(`see ${address} now`, 20)).toBe(`see ${address} now`);
  });
});

describe("placeholderIn", () => {
  it("says its first part alone where all of it would take a second row", () => {
    expect(placeholderIn("Write here, it goes out after this", 34)).toBe(
      "Write here, it goes out after this",
    );
    expect(placeholderIn("Write here, it goes out after this", 33)).toBe("Write here");
    expect(placeholderIn("Ask anything · /exit leaves", 20)).toBe("Ask anything");
    expect(placeholderIn("Write here — Omega reads while agents work", 20)).toBe("Write here");
  });
});

describe("withoutLooseSpace", () => {
  const blue = "\x1b[38;2;139;156;255m";
  const fill = "\x1b[48;2;47;50;80m";

  it("takes the space at the start of a row away and gives the row the colour that was left open", () => {
    expect(
      [`${fill}a ${blue}link over`, " three", "rows\x1b[39m end", "last"].map(withoutLooseSpace),
    ).toEqual([
      `${fill}a ${blue}link over`,
      `${blue}${fill}three`,
      `${blue}${fill}rows\x1b[39m end`,
      `${fill}last`,
    ]);
  });

  it("takes no colour over from the text before", () => {
    withoutLooseSpace(`${blue}open`, 0);
    withoutLooseSpace("another text", 0);
    expect(withoutLooseSpace("its second row", 1)).toBe("its second row");
  });
});

describe("the texts of steps without the mark of the person's words", () => {
  it("are cleaned once for each step: the same step gives the same answer, another one a new one", () => {
    const steps = [{ id: "1", output: "❯ one" }, { id: "2", output: "two" }];
    const [first, second] = unmarkedTools(steps);
    expect(first).toEqual({ id: "1", output: "» one" });
    const later = unmarkedTools([...steps, { id: "3", output: "❯ three" }]);
    expect(later[0]).toBe(first);
    expect(later[1]).toBe(second);
    expect(later[2]).toEqual({ id: "3", output: "» three" });
    expect(unmarkedTools(later)[0]).toBe(first);
    expect(unmarkedTools([{ ...steps[0]!, output: "❯ one more" }])[0]).toEqual({ id: "1", output: "» one more" });
  });
});
