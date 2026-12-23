// NTFS gives neighbouring files neighbouring numbers above 2^53, which read as one and the same JavaScript number.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { withBundleSecretFiles } from "@omega/agent-server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { deployOutputDestination, writeDeployOutput } from "./deploy-output-file.js";

const FIRST = 1_152_921_504_606_847_000n;
const real = { statSync: fs.statSync, lstatSync: fs.lstatSync, fstatSync: fs.fstatSync };
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), "omega-output-neighbours-"));
  const numbers = new Map<bigint, bigint>();
  for (const [name, read] of Object.entries(real) as [
    string,
    (at: never, options?: object) => { ino: number | bigint } | undefined,
  ][]) {
    (fs as unknown as Record<string, unknown>)[name] = (
      at: never,
      options?: { bigint?: boolean },
    ) => {
      const stat = read(at, options),
        exact = read(at, { ...options, bigint: true })?.ino as bigint;
      if (stat === undefined) return undefined;
      if (!numbers.has(exact)) numbers.set(exact, FIRST + BigInt(numbers.size));
      const ino = numbers.get(exact) as bigint;
      stat.ino = options?.bigint === true ? ino : Number(ino);
      return stat;
    };
  }
  syncBuiltinESMExports();
});
afterEach(() => {
  Object.assign(fs, real);
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
});

it("replaces an earlier output whose number is next to the credential file's, and never the credential file", () => {
  const [before, credential, after] = ["before.tgz", "credential.json", "after.tgz"].map((name) =>
    path.join(root, name),
  ) as [string, string, string];
  for (const file of [before, credential, after]) {
    fs.writeFileSync(file, "old");
    fs.statSync(file);
  }
  withBundleSecretFiles(
    () => [credential],
    () => {
      for (const file of [before, after])
        writeDeployOutput(file, "new", deployOutputDestination(file, true));
      expect(() => deployOutputDestination(credential, true)).toThrow("overwrite an excluded file");
    },
  );
  expect([before, credential, after].map((file) => fs.readFileSync(file, "utf8"))).toEqual([
    "new",
    "old",
    "new",
  ]);
});
