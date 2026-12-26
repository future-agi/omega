// NTFS gives neighbouring files neighbouring numbers above 2^53, which read as one and the same JavaScript number.
import * as fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bundleSecretFiles, withBundleSecretFiles } from "./bundle-secret-files.js";
import { bundleProject } from "./bundle.js";

const FIRST = 1_152_921_504_606_847_000n;

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const numbers = new Map<bigint, bigint>();
  const asOnNtfs = <T extends { ino: number | bigint } | undefined>(stat: T, exact: bigint): T => {
    if (stat === undefined) return stat;
    if (!numbers.has(exact)) numbers.set(exact, FIRST + BigInt(numbers.size));
    const ino = numbers.get(exact) as bigint;
    stat.ino = typeof stat.ino === "bigint" ? ino : Number(ino);
    return stat;
  };
  const wrap =
    (read: (at: never, options?: object) => { ino: number | bigint } | undefined) =>
    (at: never, options?: object) => {
      const exact = read(at, { ...options, bigint: true })?.ino as bigint;
      return asOnNtfs(read(at, options), exact);
    };
  return {
    ...actual,
    statSync: wrap(actual.statSync as never),
    lstatSync: wrap(actual.lstatSync as never),
    fstatSync: wrap(actual.fstatSync as never),
  };
});

let root: string;
const names = ["a.py", "b.py", "c.py", "d.py"];
beforeEach(async () => {
  root = path.join(await mkdtemp(path.join(tmpdir(), "omega-bundle-neighbours-")), "project");
  await mkdir(root);
  for (const name of [...names, "old.tgz"]) await writeFile(path.join(root, name), "x = 1\n");
  // In this order they get neighbouring numbers, the output in the middle.
  for (const name of ["a.py", "b.py", "old.tgz", "c.py", "d.py"])
    fs.statSync(path.join(root, name));
});
afterEach(async () => {
  await rm(path.dirname(root), { recursive: true, force: true });
});

it("leaves out only the output file, not a file whose number is next to it", () => {
  const bundle = bundleProject(root, { outputPath: path.join(root, "old.tgz") });
  expect(bundle.excluded).toEqual([{ path: "old.tgz", reason: "local-state" }]);
  expect(bundle.files.map((file) => file.path)).toEqual(names);
});

it("leaves out only the selected credential file, not a file whose number is next to it", () => {
  withBundleSecretFiles(
    () => [path.join(root, "old.tgz")],
    () => {
      const bundle = bundleProject(root);
      expect(bundle.excluded).toEqual([{ path: "old.tgz", reason: "secret" }]);
      expect(bundle.files.map((file) => file.path)).toEqual(names);
      // A caller that has only rounded numbers still gets the careful answer.
      const excluded = bundleSecretFiles();
      const selected = fs.statSync(path.join(root, "old.tgz"));
      expect(excluded?.(path.join(path.dirname(root), "another-name"), selected)).toBe(true);
    },
  );
});
