// Another program may open and close a Studio database while omega dev has it open: the sqlite3 shell, a database
// browser, a backup or restore tool. Studio opens the audit file after core's audit store already holds it, so opening
// it must never release the locks that store's connection holds. If it did, the outside program, on closing, would take
// itself for the last user and delete the write-ahead log omega dev still writes: omega dev would keep reading pages from
// a log no other program can see, a row put back from outside would still read as edited (a receipt chain reported
// broken after a restore), and rows omega dev adds would never reach the file other programs read.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execFileChild } from "../../e2e/run-child.js";
import { openStudioSqlite, type SqliteConnection } from "./sqlite.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const OUTSIDE = `const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
try { console.log(Number(db.prepare(process.argv[2]).run(...process.argv.slice(3)).changes)); } finally { db.close(); }`;

/** One outside program: its own process and connection, one statement, then close. Returns the rows it changed. */
async function outside(file: string, sql: string, ...params: string[]): Promise<number> {
  return Number((await execFileChild(process.execPath, ["--no-warnings", "-e", OUTSIDE, file, sql, ...params], { encoding: "utf8" })).trim());
}

const value = (db: SqliteConnection, id: string) => db.prepare("SELECT value FROM rows WHERE id = ?").get(id)?.["value"];

// Each outside program is a cold Node start: 0.35 s measured on a quiet machine, several times that in the package's
// loaded 4-vCPU run, and this test starts three.
describe.skipIf(process.platform === "win32")("a Studio database another program opens and closes while omega dev has it open", { timeout: 30_000 }, () => {
  it("keeps its write-ahead log, and omega dev and the outside program keep seeing each other's changes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "studio-shared-file-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "audit.sqlite");
    // The connection that holds the file first, as core's audit store holds the audit file.
    const first = await openStudioSqlite(file);
    cleanups.push(() => first.close());
    first.exec("CREATE TABLE rows (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    for (const id of ["a", "b", "c"]) first.prepare("INSERT INTO rows VALUES (?, 'kept')").run(id);
    // Studio opens the same file again, as its audit file reads do after core's store has opened it.
    const second = await openStudioSqlite(file);
    cleanups.push(() => second.close());

    expect(await outside(file, "UPDATE rows SET value = 'edited' WHERE id = ?", "b")).toBe(1);
    expect(existsSync(`${file}-wal`)).toBe(true);
    expect(value(second, "b")).toBe("edited");

    expect(await outside(file, "UPDATE rows SET value = 'kept' WHERE id = ?", "b")).toBe(1);
    expect(value(second, "b")).toBe("kept");

    first.prepare("INSERT INTO rows VALUES ('d', 'kept')").run();
    expect(await outside(file, "UPDATE rows SET value = 'seen' WHERE id = ?", "d")).toBe(1);
    expect(value(first, "d")).toBe("seen");
  });
});
