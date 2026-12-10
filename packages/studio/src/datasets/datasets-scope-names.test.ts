import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { studioDatasetRowLine, StudioProtocolError } from "@omega/studio-protocol";
import { studioLocalFiles } from "./files.js";
import { StudioDatasets } from "./store.js";

/** A dataset's identity is (stamp key, name): one name in two scopes is two datasets, and nothing reveals which exist. */
const AT = "2030-01-01T00:00:00.000Z";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const alice = { owner: "alice" }, bob = { owner: "bob" };
const row = (text: string) => ({ input: { text }, output: null, source: null });
const make = (folder?: string) => {
  const dir = folder ?? mkdtempSync(path.join(tmpdir(), "omega-scope-names-"));
  if (folder === undefined) dirs.push(dir);
  return { dir, datasets: new StudioDatasets(studioLocalFiles(dir, ".jsonl")) };
};
const status = (call: () => unknown): number | undefined => {
  try { call(); return 200; } catch (error) { return error instanceof StudioProtocolError ? error.status : undefined; }
};
const bytes = (call: () => unknown): string => {
  try { return `ok ${JSON.stringify(call())}`; } catch (error) { return error instanceof StudioProtocolError ? `${error.status} ${error.code} ${error.message}` : String(error); }
};
const legacyRow = JSON.stringify({ id: "row_legacy", input: { text: "old" }, output: null, source: null, createdAt: AT });

describe("per-scope dataset names", () => {
  it("two scopes each create eval-set: the rows stay independent and each lists only its own", () => {
    const { datasets } = make();
    datasets.add("eval-set", row("a1"), AT, { scope: alice, stamp: alice });
    datasets.add("eval-set", row("b1"), AT, { scope: bob, stamp: bob });
    datasets.add("eval-set", row("a2"), AT, { scope: alice, stamp: alice });
    expect(datasets.get("eval-set", alice).rows.map((item) => item.input)).toEqual([{ text: "a1" }, { text: "a2" }]);
    expect(datasets.get("eval-set", bob).rows.map((item) => item.input)).toEqual([{ text: "b1" }]);
    expect(datasets.list(alice).datasets.map((item) => [item.name, item.rows])).toEqual([["eval-set", 2]]);
    expect(datasets.list(bob).datasets.map((item) => [item.name, item.rows])).toEqual([["eval-set", 1]]);
  });

  it("a scoped caller cannot read, list, write to or delete another scope's eval-set, or the unstamped one: each answers as a missing dataset", () => {
    const { datasets } = make();
    datasets.add("eval-set", row("alice's"), AT, { scope: alice, stamp: alice });
    datasets.add("eval-set", row("unstamped"), AT, {});
    const added = datasets.get("eval-set", alice).rows[0]!;
    const others: Array<[string, () => unknown]> = [
      ["get", () => datasets.get("eval-set", bob)], ["delete", () => datasets.remove("eval-set", bob)],
      ["deleteRow", () => datasets.delete("eval-set", added.id, bob)], ["updateRow", () => datasets.update("eval-set", added.id, { input: { text: "x" } }, bob)]
    ];
    for (const [operation, call] of others) expect([operation, status(call)]).toEqual([operation, 404]);
    expect(datasets.list(bob).datasets).toEqual([]);
    // Bob's writes land in bob's own dataset: alice's and the unstamped rows are untouched.
    datasets.add("eval-set", row("bob's"), AT, { scope: bob, stamp: bob });
    expect(datasets.remove("eval-set", bob)).toBe(1);
    expect(datasets.get("eval-set", alice).rows.map((item) => item.input)).toEqual([{ text: "alice's" }]);
    expect(datasets.get("eval-set").rows.map((item) => item.input)).toEqual([{ text: "unstamped" }]);
    expect(status(() => datasets.get("eval-set", bob))).toBe(404);
  });

  it("the create answer and the missing answer are byte-identical whether or not the name exists in another scope", () => {
    const { datasets } = make();
    datasets.add("taken", row("alice's"), AT, { scope: alice, stamp: alice });
    const fixed = row("same");
    const withName = bytes(() => { const added = datasets.add("taken", fixed, AT, { scope: bob, stamp: bob }); return { rows: added.rows, source: added.row.source }; });
    const free = bytes(() => { const added = datasets.add("free", fixed, AT, { scope: bob, stamp: bob }); return { rows: added.rows, source: added.row.source }; });
    expect(withName).toBe(free);
    datasets.add("held", row("alice's"), AT, { scope: alice, stamp: alice });
    const many = (name: string) => bytes(() => { const added = datasets.addMany(name, [fixed], AT, { scope: bob, stamp: bob }); return { rows: added.rows, count: added.added.length }; });
    expect(many("held")).toBe(many("open"));
    // The same for the reads: another scope's name and a name nobody holds answer with the same bytes.
    expect(bytes(() => datasets.get("held", { owner: "dave" })).replace("held", "<n>")).toBe(bytes(() => datasets.get("never", { owner: "dave" })).replace("never", "<n>"));
    expect(bytes(() => datasets.get("taken", { owner: "carol" })).replace("taken", "<n>")).toBe(bytes(() => datasets.get("never", { owner: "carol" })).replace("never", "<n>"));
  });

  it("a creating write whose stamp does not satisfy its scope is refused 403 before anything is written, whatever the name", () => {
    const { datasets, dir } = make();
    datasets.add("taken", row("alice's"), AT, { scope: alice, stamp: alice });
    for (const name of ["taken", "free"]) {
      expect([name, status(() => datasets.add(name, row("x"), AT, { scope: bob, stamp: alice }))]).toEqual([name, 403]);
      expect([name, status(() => datasets.addMany(name, [row("x")], AT, { scope: bob }))]).toEqual([name, 403]);
    }
    expect(datasets.list(bob).datasets).toEqual([]);
    expect(readdirSync(dir)).toEqual(["scopes"]);
  });

  it("an unscoped caller with handlers sees only the unstamped datasets", () => {
    const { datasets } = make();
    datasets.add("mine", row("m"), AT, { scope: alice, stamp: alice });
    datasets.add("plain", row("p"), AT, {});
    expect(datasets.list(undefined).datasets.map((item) => item.name)).toEqual(["plain"]);
    expect(datasets.list({}).datasets.map((item) => item.name)).toEqual(["plain"]);
    expect(status(() => datasets.get("mine"))).toBe(404);
    expect(status(() => datasets.get("mine", {}))).toBe(404);
    expect(datasets.list(alice).datasets.map((item) => item.name)).toEqual(["mine"]);
  });

  it("no scope or tenant text reaches a path: a folder is a fixed-length hex hash", () => {
    const { datasets, dir } = make();
    datasets.add("eval-set", row("a"), AT, { scope: { owner: "tenant-secret-name" }, stamp: { owner: "tenant-secret-name" } });
    const listing = (folder: string): string[] => readdirSync(folder, { withFileTypes: true })
      .flatMap((entry) => entry.isDirectory() ? [entry.name, ...listing(path.join(folder, entry.name)).map((child) => `${entry.name}/${child}`)] : [entry.name]);
    const all = listing(dir);
    expect(all.join("\n")).not.toMatch(/tenant|secret|owner|alice/);
    const folders = readdirSync(path.join(dir, "scopes"));
    expect(folders).toHaveLength(1);
    expect(folders[0]).toMatch(/^[0-9a-f]{32}$/);
  });

  it("a path-traversal or tenant-text name is refused before any path is built", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "omega-scope-traversal-"));
    dirs.push(parent);
    const dir = path.join(parent, "datasets");
    const { datasets } = make(dir);
    for (const name of ["../escape", "a/b", "..", "", "x".repeat(65), "ünï", "a.b", "tenant:alice/../x"]) {
      expect([name, status(() => datasets.add(name, row("x"), AT, { scope: alice, stamp: alice }))]).toEqual([name, 400]);
      expect([name, status(() => datasets.addMany(name, [row("x")], AT, {}))]).toEqual([name, 400]);
      expect([name, status(() => datasets.get(name, alice))]).toEqual([name, 400]);
      expect([name, status(() => datasets.remove(name, alice))]).toEqual([name, 400]);
    }
    expect(existsSync(path.join(dir, "scopes"))).toBe(false);
    expect(readdirSync(parent)).toEqual([]);
  });
});

describe("dataset layout migration", () => {
  const oldLayout = () => {
    const folder = mkdtempSync(path.join(tmpdir(), "omega-scope-migrate-"));
    dirs.push(folder);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "legacy.jsonl"), `${legacyRow}\n`);
    writeFileSync(path.join(folder, "second.jsonl"), `${studioDatasetRowLine({ id: "row_2", input: { n: 2 }, output: null, source: null, createdAt: AT })}\n`);
    return folder;
  };

  it("a store with old-layout files reads needs-migration, then ready after migrate(); the files move to the unstamped key unchanged", () => {
    const folder = oldLayout();
    const before = readFileSync(path.join(folder, "legacy.jsonl"), "utf8");
    const { datasets } = make(folder);
    expect(datasets.layout()).toEqual({ state: "needs-migration", legacy: 2 });
    expect(datasets.migrate()).toEqual({ moved: 2, alreadyMoved: 0 });
    expect(datasets.layout()).toEqual({ state: "ready" });
    expect(readdirSync(folder).filter((file) => file.endsWith(".jsonl"))).toEqual([]);
    const unstamped = datasets.get("legacy");
    expect(unstamped.rows.map((item) => item.id)).toEqual(["row_legacy"]);
    expect(unstamped.location).not.toContain(folder);
    expect(unstamped.location).not.toMatch(/^\//);
    expect(readFileSync(datasets.fileOf("legacy")!, "utf8")).toBe(before);
    expect(datasets.list().datasets.map((item) => item.name)).toEqual(["legacy", "second"]);
    expect(datasets.list(alice).datasets).toEqual([]);
    expect(status(() => datasets.get("legacy", alice))).toBe(404);
  });

  it("a second migrate() changes nothing", () => {
    const folder = oldLayout();
    const { datasets } = make(folder);
    datasets.migrate();
    const snapshot = (): string => JSON.stringify(readdirSync(path.join(folder, "scopes"), { recursive: true }).sort());
    const first = snapshot();
    expect(datasets.migrate()).toEqual({ moved: 0, alreadyMoved: 2 });
    expect(snapshot()).toBe(first);
    expect(datasets.get("legacy").rows).toHaveLength(1);
  });

  it("a file whose name the new layout already holds stays where it is, and nothing is overwritten", () => {
    const folder = oldLayout();
    const { datasets } = make(folder);
    datasets.add("legacy", row("new"), AT, {});
    expect(datasets.migrate()).toEqual({ moved: 1, alreadyMoved: 1 });
    expect(readFileSync(path.join(folder, "legacy.jsonl"), "utf8")).toBe(`${legacyRow}\n`);
    expect(datasets.get("legacy").rows.map((item) => item.input)).toEqual([{ text: "new" }]);
  });
});
