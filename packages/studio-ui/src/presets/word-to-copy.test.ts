import { expect, it } from "vitest";
import { wordToCopy } from "./word-to-copy.js";

it("a name stands in a command only when it is one plain word", () => {
  for (const name of ["reviewer", "team/reviewer.v2", "a:b"])
    expect(wordToCopy(name, "ID")).toBe(name);
  for (const name of ["", "a b", "a;b", "a$b", "a`b", "a'b", "-a", "ä"])
    expect(wordToCopy(name, "ID")).toBe("ID");
});
