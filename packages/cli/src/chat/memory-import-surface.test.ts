import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/memory";
import { afterEach, describe, expect, it } from "vitest";
import { expectGrowthWithLength } from "./growth-with-length.test-helper.js";
import { importAutoMemory } from "./memory-import-surface.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Imports one auto-memory file with this text into an empty store; the dates its rules were stored with. */
async function importedDates(text: string): Promise<unknown[]> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-memory-import-date-"));
  roots.push(root);
  const directory = path.join(
    root,
    ".claude",
    "projects",
    root.replaceAll(path.sep, "-"),
    "memory",
  );
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "memory.md"), text, "utf8");
  const store = new InMemoryMemoryStore();
  await importAutoMemory("claude", root, "workspace-1", store, { HOME: root });
  return (await store.list()).map(
    (record) =>
      (record.metadata as { import?: { sourceDate?: string } } | undefined)?.import?.sourceDate,
  );
}

describe("the date of an imported memory file", () => {
  it.each([
    ["on the line of its label", "# Notes\nUpdated: 2026-01-02\n\n- Keep this rule."],
    ["on the line below its label", "date:\n2026-01-02\n\n- Keep this rule."],
    [
      "after blank lines and an indent",
      "# Notes\n\n \t\n  created : 2026-01-02\n\n- Keep this rule.",
    ],
    [
      "of the first label with a date",
      "date: soon\nupdated: 2026-01-02\ncreated: 2025-03-04\n\n- Keep this rule.",
    ],
  ])("is found %s", async (_where, text) => {
    expect(new Set(await importedDates(text))).toEqual(new Set(["2026-01-02"]));
  });

  it("is not read from a label inside a line", async () => {
    const dates = await importedDates("- The due date: 2026-01-02 has passed.");
    expect(dates).toHaveLength(1);
    expect(dates).not.toContain("2026-01-02");
  });

  it("is looked for in time that grows with the length of the file", async () => {
    await expectGrowthWithLength(async (size) => {
      expect(await importedDates(`${"\n".repeat(size)}- Keep this rule.`)).toHaveLength(1);
    }, 4_000);
  }, 30_000);
});
