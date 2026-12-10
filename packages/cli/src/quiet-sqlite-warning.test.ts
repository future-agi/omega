import { describe, expect, it, vi } from "vitest";
import { installQuietSqliteWarning } from "./quiet-sqlite-warning.js";

describe("installQuietSqliteWarning", () => {
  it("drops only the SQLite experimental warning", () => {
    const seen: unknown[] = [];
    const fake = { emitWarning: vi.fn((w: unknown) => { seen.push(w); }) } as unknown as NodeJS.Process;
    installQuietSqliteWarning(fake);
    fake.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");
    fake.emitWarning("Something else", "ExperimentalWarning");
    fake.emitWarning("deprecated thing", "DeprecationWarning");
    expect(seen).toEqual(["Something else", "deprecated thing"]);
  });
});
