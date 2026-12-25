// The project watcher on a real directory: a burst of edits arrives as one batch after the quiet period;
// dependencies, the store, VCS data and editor scratch files never do. No model is involved.
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore } from "@omega/core";
import { changedSince, isIgnoredProjectPath, studioOwnFiles, watchStudioProject, type StudioProjectWatcher } from "./watcher.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("project watcher", () => {
  it("ignores dependencies, the store, VCS data, build output and editor scratch files", () => {
    for (const ignored of ["node_modules/x/index.js", ".omega/studio/studio.sqlite", ".git/index", "dist/a.js", "entries/.!123!router.ts",
      "entries/router.ts~", "entries/.router.ts.swp", ".DS_Store", "debug.log", "src/node_modules/y.js"]) {
      expect(isIgnoredProjectPath(ignored), ignored).toBe(true);
    }
    for (const watched of ["entries/router.ts", "omega.studio.json", ".env", "src/tools/lookup.mjs"]) {
      expect(isIgnoredProjectPath(watched), watched).toBe(false);
    }
  });

  it("hands over a change in a linked package of the workspace too, named from the project, and stops with it", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-watch-linked-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const [project, shared] = [path.join(root, "agent"), path.join(root, "shared")];
    for (const dir of [project, path.join(shared, "src"), path.join(shared, "dist"), path.join(root, "node_modules")]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ workspaces: ["agent", "shared"] }));
    writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "agent", dependencies: { shared: "*" } }));
    writeFileSync(path.join(shared, "package.json"), JSON.stringify({ name: "shared" }));
    symlinkSync(shared, path.join(root, "node_modules", "shared"), "junction");
    const way = path.join(root, "node_modules", ".links", "way");
    mkdirSync(path.dirname(way));
    symlinkSync(project, way, "junction");
    const [store, notes] = [path.join(shared, "runs.sqlite"), path.join(shared, "notes.txt")];
    await wait(100);
    const batches: string[][] = [];
    const watcher = watchStudioProject({ root: way, ignoredFiles: [store], ignore: (file) => file === "../shared/notes.txt", debounceMs: 150, onChange: (files) => { batches.push([...files]); } });
    cleanups.push(() => watcher.close());
    await wait(100);
    for (const file of [store, `${store}-wal`, notes, path.join(shared, "dist", "built.js")]) writeFileSync(file, "x");
    writeFileSync(path.join(shared, "src", "index.ts"), "export const a = 1;\n");
    writeFileSync(path.join(project, "own.ts"), "export const b = 1;\n");
    await expect.poll(() => batches.flat(), { timeout: 3_000 }).toEqual(expect.arrayContaining(["../shared/src/index.ts", "own.ts"]));
    expect(batches.flat().filter((file) => /dist|runs|notes/.test(file))).toEqual([]);
    watcher.close();
    const seen = batches.length;
    writeFileSync(path.join(shared, "src", "index.ts"), "export const a = 2;\n");
    await wait(500);
    expect(batches).toHaveLength(seen);
  }, 10_000);

  it("knows Studio's own files through a link, also where the native lookup of a real path fails, as on some Windows drives", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-watch-names-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, "real", "project"), { recursive: true });
    symlinkSync(path.join(root, "real"), path.join(root, "way"), "junction");
    const known = () => studioOwnFiles(path.join(root, "way", "project"), [path.join(root, "real", "project", "runs.sqlite")])("runs.sqlite");
    expect(known()).toBe(true);
    const native = vi.spyOn(realpathSync, "native").mockImplementation(() => { throw new Error("EISDIR"); });
    cleanups.push(() => native.mockRestore());
    expect(known()).toBe(true);
  });

  it("hands a burst of edits over once, after the quiet period, and nothing for ignored paths", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-watch-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, "entries"));
    mkdirSync(path.join(root, ".omega"));
    mkdirSync(path.join(root, "node_modules"));
    await wait(100);
    const batches: string[][] = [];
    const watcher: StudioProjectWatcher = watchStudioProject({ root, debounceMs: 150, onChange: (files) => { batches.push([...files]); } });
    cleanups.push(() => watcher.close());
    await wait(100);
    writeFileSync(path.join(root, ".omega", "store.sqlite"), "x");
    writeFileSync(path.join(root, "node_modules", "dep.js"), "x");
    await wait(400);
    expect(batches).toEqual([]);
    writeFileSync(path.join(root, "entries", "a.ts"), "export const a = 1;\n");
    await wait(40);
    writeFileSync(path.join(root, "entries", "b.ts"), "export const b = 1;\n");
    await wait(40);
    writeFileSync(path.join(root, "entries", "a.ts"), "export const a = 2;\n");
    for (let tries = 0; tries < 50 && batches.length === 0; tries += 1) await wait(50);
    await wait(300);
    expect(batches).toEqual([["entries/a.ts", "entries/b.ts"]]);
  });

  it("never reloads for the files it is told are Studio's own (a --store inside the project and its SQLite sidecars)", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-watch-own-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, "entries"));
    mkdirSync(path.join(root, "data"));
    const store = path.join(root, "data", "dev-runs.sqlite");
    const own = [store, `${store}-journal`, `${store}-wal`, `${store}-shm`, path.join(root, "studio.key")];
    for (const file of [...own, path.join(root, "entries", "a.ts")]) writeFileSync(file, "x");
    await wait(100);
    const batches: string[][] = [];
    const watcher = watchStudioProject({
      root, debounceMs: 100, ignoredFiles: [store, path.join(root, "studio.key"), undefined], onChange: (files) => { batches.push([...files]); }
    });
    cleanups.push(() => watcher.close());
    await wait(100);
    // A write and a bare mtime change (what SQLite and a touch do) to each of Studio's own files: no reload.
    for (const file of own) { writeFileSync(file, "y"); utimesSync(file, new Date(), new Date()); }
    await wait(500);
    expect(batches).toEqual([]);
    // The same bare mtime change on the project's own code is a change.
    utimesSync(path.join(root, "entries", "a.ts"), new Date(), new Date());
    for (let tries = 0; tries < 50 && batches.length === 0; tries += 1) await wait(50);
    await wait(200);
    expect(batches).toEqual([["entries/a.ts"]]);
  });

  it("is not started by a database or a memory file the project's agents write, and still by the files beside them", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-watch-stores-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const data = path.join(root, "data");
    mkdirSync(data);
    await wait(100);
    const batches: string[][] = [];
    const watcher = watchStudioProject({ root, debounceMs: 200, onChange: (files) => { batches.push([...files]); } });
    cleanups.push(() => watcher.close());
    await wait(100);
    const memory = new FileMemoryStore(path.join(data, "customers.json"));
    for (const turn of [1, 2]) {
      // Opened and closed by the turn, as a tool does: SQLite removes the files beside the database again.
      for (const mode of ["WAL", "DELETE"]) {
        const db = new DatabaseSync(path.join(data, `${mode}.sqlite`));
        db.exec(`PRAGMA journal_mode=${mode}; CREATE TABLE IF NOT EXISTS facts (n); INSERT INTO facts VALUES (${turn})`);
        db.close();
      }
      await memory.put({ scope: "global", content: `Fact ${turn}`, tags: [], importance: 0.5 });
      await memory.search({ text: "Fact", scopes: ["global"] });
      await wait(700);
      expect(batches, `turn ${turn}`).toEqual([]);
    }
    writeFileSync(path.join(data, "prices.json"), "{}");
    writeFileSync(path.join(data, "customers.json.ts"), "export {};");
    for (let tries = 0; tries < 50 && batches.length === 0; tries += 1) await wait(50);
    await wait(300);
    expect(batches).toEqual([["data/customers.json.ts", "data/prices.json"]]);
  });

  it("takes a file last changed before the worker began loading for no change (a late event of a fresh copy); a gone one is", async () => {
    const since = 1_800_000_000_000.5;
    expect(changedSince({ mtimeMs: since - 5_000.25, ctimeMs: since - 4_000.75 }, since)).toBe(false);
    expect(changedSince({ mtimeMs: since - 5_000.25, ctimeMs: since + 1 }, since)).toBe(true); // renamed or chmod-ed in since
    expect(changedSince({ mtimeMs: since + 10, ctimeMs: since + 10 }, since)).toBe(true);
    expect(changedSince({ mtimeMs: 1_799_999_999_000, ctimeMs: 1_799_999_999_000 }, since)).toBe(true); // whole seconds: may be rounded
    expect(changedSince({ mtimeMs: 1_799_999_990_000, ctimeMs: 1_799_999_990_000 }, since)).toBe(false);
    expect(changedSince(undefined, since)).toBe(true);
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-watch-since-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, "entries"));
    for (const name of ["a.ts", "b.ts"]) writeFileSync(path.join(root, "entries", name), "export const x = 1;\n");
    await wait(100);
    const batches: string[][] = [];
    // The worker began loading after these files were last written (an hour on, so the writes below are older too).
    const watcher = watchStudioProject({ root, debounceMs: 100, since: Date.now() + 3_600_000, onChange: (files) => { batches.push([...files]); } });
    cleanups.push(() => watcher.close());
    await wait(100);
    writeFileSync(path.join(root, "entries", "a.ts"), "export const x = 1;\n");
    await wait(500);
    expect(batches).toEqual([]);
    unlinkSync(path.join(root, "entries", "b.ts"));
    for (let tries = 0; tries < 50 && batches.length === 0; tries += 1) await wait(50);
    await wait(200);
    expect(batches).toEqual([["entries/b.ts"]]);
  });

  it("sees every save that replaces a file (written beside it, then renamed over it), and a plain write after them", async () => {
    // Linux's recursive watch loses a replaced file after its first change (watcher.ts): each save here must still count.
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-studio-watch-rename-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, "entries"));
    const file = path.join(root, "entries", "checkout.ts");
    writeFileSync(file, "v0\n");
    await wait(100);
    const batches: string[][] = [];
    const watcher = watchStudioProject({ root, debounceMs: 100, onChange: (files) => { batches.push([...files]); } });
    cleanups.push(() => watcher.close());
    await wait(150);
    for (let n = 1; n <= 3; n += 1) {
      const temp = path.join(root, "entries", `.checkout.ts.omega-studio-${n}.tmp`);
      writeFileSync(temp, `v${n}\n`);
      renameSync(temp, file);
      await wait(500);
      expect(batches.length, `save ${n}: ${JSON.stringify(batches)}`).toBe(n);
      expect(batches.at(-1)).toEqual(["entries/checkout.ts"]);
    }
    writeFileSync(file, "plain\n");
    await wait(500);
    expect(batches).toHaveLength(4);
  });
});
