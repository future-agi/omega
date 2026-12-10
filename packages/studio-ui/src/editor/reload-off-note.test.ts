import { describe, expect, it } from "vitest";
import { reloadOffNote } from "./reload-off-note.js";

describe("the line under a save when the worker does not reload", () => {
  it("on omega serve says where the code was saved, when runs use it and what a redeploy does", () => {
    expect(reloadOffNote("omega serve")).toBe("Saved on this deployment. Runs use this code after it restarts; a redeploy from your project replaces it.");
  });
  it("on omega dev (or an unnamed server) keeps the restart line", () => {
    for (const name of ["omega dev", undefined]) expect(reloadOffNote(name)).toBe("omega dev does not reload on its own here; restart it to run the new code.");
  });
});
