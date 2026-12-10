import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SHARE_RUNNING_WORDS } from "./share-words.js";
import { SHARE_RUNNING_WORDS as FIRST_LOAD_WORDS } from "./share-running.js";

const source = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

describe("Share stays out of the page's first load", () => {
  it("the page's workspace actions import only the one running sentence, and open the dialog through a dynamic import", () => {
    const actions = source("../app/workspace-actions.tsx");
    const staticShareImports = [...actions.matchAll(/^import [^;]*from "\.\.\/share\/([^"]+)";/gm)].map((match) => match[1]);
    expect(staticShareImports).toEqual(["share-running.js"]);
    expect(actions).toMatch(/import\("\.\.\/share\/ShareSheet\.js"\)/);
  });

  it("the dialog's words and the first load's sentence are the same string", () => {
    expect(SHARE_RUNNING_WORDS).toBe(FIRST_LOAD_WORDS);
  });
});
