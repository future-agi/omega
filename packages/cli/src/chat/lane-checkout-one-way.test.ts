import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("the checkout of a background task", () => {
  it("is deleted in one place only, so that what is asked before it goes is asked every time", () => {
    const source = readFileSync(new URL("./background-runtime.ts", import.meta.url), "utf8");
    expect(source.split("removeBackgroundWorktree(")).toHaveLength(2);
    const [, body = ""] = source.split("  const removeLaneCheckout = async (");
    expect(body.split("\n  };\n")[0]).toContain("removeBackgroundWorktree(");
  });
});
