import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCodingTasks } from "./coding/dataset.js";
import { loadToolcallTasks } from "./toolcall/dataset.js";

describe("a dataset line that is not valid JSON", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omega-broken-dataset-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("is named by its number and not quoted", () => {
    const file = join(root, "tasks.jsonl");
    writeFileSync(file, `{"id": ${["zqv", "wkx", "jyp"].join("")}}\n`);
    const said = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return (error as Error).message;
      }
      return "";
    };
    expect(said(() => loadCodingTasks(file))).toBe(`coding dataset ${file} line 1: invalid JSON`);
    expect(said(() => loadToolcallTasks(file))).toBe(`toolcall dataset ${file}:1: invalid JSON`);
  });
});
