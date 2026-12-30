import { describe, expect, it } from "vitest";
import { expandTabs, TAB_WIDTH } from "./tab-expand.js";

describe("expandTabs", () => {
  it("uses a tab width of 4", () => {
    expect(TAB_WIDTH).toBe(4);
  });

  it("expands each tab to the next tab stop", () => {
    expect(expandTabs("\tx")).toBe("    x");
    expect(expandTabs("ab\tx")).toBe("ab  x");
    expect(expandTabs("abcd\tx")).toBe("abcd    x");
    expect(expandTabs("\t\tx")).toBe("        x");
  });

  it("counts wide characters as two cells", () => {
    expect(expandTabs("\u4f60\tx")).toBe("\u4f60  x");
  });

  it("restarts the column after each newline", () => {
    expect(expandTabs("abc\n\tx")).toBe("abc\n    x");
  });

  it("returns tab-free text unchanged", () => {
    expect(expandTabs("no tabs here")).toBe("no tabs here");
  });
});
