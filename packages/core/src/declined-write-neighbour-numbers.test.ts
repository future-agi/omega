// NTFS gives neighbouring files neighbouring numbers above 2^53, which read as one and the same JavaScript number.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeclinedWriteLedger } from "./declined-write-ledger.js";

const FIRST = 1_152_921_504_606_847_000n;

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const numbers = new Map<bigint, bigint>();
  const statSync = (at: string, options?: { bigint?: boolean }) => {
    const exact = actual.statSync(at, { bigint: true }).ino;
    if (!numbers.has(exact)) numbers.set(exact, FIRST + BigInt(numbers.size));
    const ino = numbers.get(exact) as bigint;
    return Object.assign(actual.statSync(at, options), {
      ino: options?.bigint === true ? ino : Number(ino),
    });
  };
  return { ...actual, statSync };
});

let root = "";
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("declines only the declined file, not a file whose number is next to it", async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-declined-neighbours-"));
  for (const name of ["a.txt", "declined.txt", "b.txt"])
    await writeFile(path.join(root, name), "x");
  const ledger = createDeclinedWriteLedger([], root);
  ledger.decline(["declined.txt"]);
  expect(["declined.txt", "a.txt", "b.txt"].map((name) => ledger.isDeclined(name))).toEqual([
    true,
    false,
    false,
  ]);
});
