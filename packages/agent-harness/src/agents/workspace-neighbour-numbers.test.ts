// NTFS gives neighbouring files neighbouring numbers above 2^53, which read as one and the same JavaScript number.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { stageWorkspace } from "./sandbox-stage.js";
import { createAgentWorkspace } from "./workspace.js";

type Read = (this: unknown, ...args: unknown[]) => unknown;
type Seen = { ino: number | bigint } | undefined;
const FIRST = 1_152_921_504_606_847_000n;
let root: string;
let restore: () => void;

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "omega-agent-neighbours-")));
  const numbers = new Map<bigint, bigint>();
  const number = (stat: Seen, exact: Seen): Seen => {
    if (stat === undefined || exact === undefined) return stat;
    const key = exact.ino as bigint;
    if (!numbers.has(key)) numbers.set(key, FIRST + BigInt(numbers.size));
    const ino = numbers.get(key) as bigint;
    stat.ino = typeof stat.ino === "bigint" ? ino : Number(ino);
    return stat;
  };
  const handle = await fs.promises.open(root, "r");
  const handles = Object.getPrototypeOf(handle) as object;
  await handle.close();
  const undo: (() => void)[] = [];
  // `at` is the place of the options in the call.
  const wrap = (owner: object, name: string, at: number, sync: boolean) => {
    const read = (owner as Record<string, Read>)[name] as Read;
    const exactly = (args: unknown[]) =>
      Object.assign([...args], { [at]: { ...(args[at] as object | undefined), bigint: true } });
    (owner as Record<string, unknown>)[name] = sync
      ? function (this: unknown, ...args: unknown[]) {
          return number(read.apply(this, args) as Seen, read.apply(this, exactly(args)) as Seen);
        }
      : async function (this: unknown, ...args: unknown[]) {
          return number(
            (await read.apply(this, args)) as Seen,
            (await read.apply(this, exactly(args))) as Seen,
          );
        };
    undo.push(() => {
      (owner as Record<string, unknown>)[name] = read;
    });
  };
  for (const name of ["statSync", "lstatSync", "fstatSync"]) wrap(fs, name, 1, true);
  for (const name of ["stat", "lstat"]) wrap(fs.promises, name, 1, false);
  wrap(handles, "stat", 0, false);
  syncBuiltinESMExports();
  restore = () => {
    for (const back of undo) back();
    syncBuiltinESMExports();
  };
});
afterEach(() => {
  restore();
  fs.rmSync(root, { recursive: true, force: true });
});

it("keeps only the credential file from the agent, not a file whose number is next to it", async () => {
  const names = ["a.txt", "credential.json", "b.txt"],
    credential = path.join(root, "credential.json");
  for (const name of names) {
    fs.writeFileSync(path.join(root, name), name);
    fs.statSync(path.join(root, name));
  }
  const { signal } = new AbortController();
  const workspace = createAgentWorkspace(root, signal, [credential]);
  expect([await workspace.readFile("a.txt"), await workspace.readFile("b.txt")]).toEqual([
    "a.txt",
    "b.txt",
  ]);
  await expect(workspace.readFile("credential.json")).rejects.toThrow(
    "Protected workspace path refused",
  );

  const stage = await stageWorkspace({
    workspaceRoot: root,
    outputDir: "out",
    protectedFiles: [credential],
    signal,
  });
  expect(
    fs
      .readdirSync(stage.src)
      .filter((name) => names.includes(name))
      .sort(),
  ).toEqual(["a.txt", "b.txt"]);
});

it("writes into the output folder itself when its name is given in other letter case, not into the folder next to it", async (context) => {
  for (const name of ["a", "out", "b"]) {
    fs.mkdirSync(path.join(root, name));
    fs.statSync(path.join(root, name));
  }
  if (!fs.existsSync(path.join(root, "OUT"))) context.skip();
  const stage = await stageWorkspace({
    workspaceRoot: root,
    outputDir: "OUT",
    protectedFiles: [],
    signal: new AbortController().signal,
  });
  expect(stage.outputDir).toBe("out");
});
