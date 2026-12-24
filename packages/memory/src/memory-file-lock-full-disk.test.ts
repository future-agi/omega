/** A lock file whose token cannot be written (a full disk) is taken away again: left behind it would hold up every later write. */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { storePathOf } from "./held-directory.test-support.js";

let full = false;
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    if (full && storePathOf(args[0]).endsWith(".lock")) {
      handle.writeFile = async () => {
        throw Object.assign(new Error("ENOSPC: injected"), { code: "ENOSPC" });
      };
    }
    return handle;
  };
  return { ...actual, default: { ...actual, open }, open };
});

const { writeFileExclusively } = await import("./memory-file-lock.js");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-lock-full-disk-"));
});
afterEach(async () => {
  full = false;
  await rm(dir, { recursive: true, force: true });
});

it("leaves no lock behind when the disk is full, so the next write does not wait for it", async () => {
  const file = path.join(dir, "store.json");
  full = true;
  await expect(writeFileExclusively(file, async () => "one")).rejects.toMatchObject({
    code: "ENOSPC",
  });
  expect(existsSync(`${file}.lock`)).toBe(false);
  full = false;
  const started = Date.now();
  await writeFileExclusively(file, async () => "two", { timeoutMs: 1_000 });
  expect(Date.now() - started).toBeLessThan(900);
  expect(await readFile(file, "utf8")).toBe("two");
});
