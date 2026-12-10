// The Studio worker drops one warning, Node 22's "ExperimentalWarning: SQLite is an experimental feature" (its run
// store loads node:sqlite), the same way the omega CLI's own process does. Every other warning reaches Node's handler
// with its arguments as given. A stand-in process object records what passes through.
import { describe, expect, it, vi } from "vitest";
import { installQuietSqliteWarning, isSqliteExperimentalWarning } from "./quiet-sqlite-warning.js";

const SQLITE = "SQLite is an experimental feature and might change at any time";

function standIn(): { readonly proc: NodeJS.Process; readonly seen: unknown[][] } {
  const seen: unknown[][] = [];
  const proc = { emitWarning: vi.fn((...args: unknown[]) => { seen.push(args); }) } as unknown as NodeJS.Process;
  installQuietSqliteWarning(proc);
  return { proc, seen };
}

describe("the Studio worker's SQLite warning filter", () => {
  it("drops the SQLite ExperimentalWarning, given as a string and type or as an Error", () => {
    const { proc, seen } = standIn();
    proc.emitWarning(SQLITE, "ExperimentalWarning");
    proc.emitWarning(SQLITE, { type: "ExperimentalWarning" });
    const error = new Error(SQLITE);
    error.name = "ExperimentalWarning";
    proc.emitWarning(error);
    expect(seen).toEqual([]);
  });

  it("passes every other warning through with its arguments", () => {
    const { proc, seen } = standIn();
    proc.emitWarning("The fetch API is an experimental feature", "ExperimentalWarning");
    proc.emitWarning(SQLITE, "DeprecationWarning", "DEP0000");
    proc.emitWarning("Buffer() is deprecated", { type: "DeprecationWarning", code: "DEP0005" });
    proc.emitWarning("a plain warning");
    expect(seen).toEqual([
      ["The fetch API is an experimental feature", "ExperimentalWarning"],
      [SQLITE, "DeprecationWarning", "DEP0000"],
      ["Buffer() is deprecated", { type: "DeprecationWarning", code: "DEP0005" }],
      ["a plain warning"]
    ]);
  });

  it("matches only the SQLite ExperimentalWarning", () => {
    expect(isSqliteExperimentalWarning(SQLITE, "ExperimentalWarning")).toBe(true);
    expect(isSqliteExperimentalWarning(SQLITE, "DeprecationWarning")).toBe(false);
    expect(isSqliteExperimentalWarning("VM modules is an experimental feature", "ExperimentalWarning")).toBe(false);
    expect(isSqliteExperimentalWarning(`see: ${SQLITE}`, "ExperimentalWarning")).toBe(false);
    expect(isSqliteExperimentalWarning(undefined, undefined)).toBe(false);
  });
});
