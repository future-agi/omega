import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileAtomically } from "./memory-file-lock.js";
import { PinnedStoreFile } from "./pinned-store-file.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("pinned auxiliary memory writes", () => {
  it("refuses a write after the pinned directory is exchanged", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-pinned-aux-"));
    roots.push(root);
    const ana = path.join(root, "ana");
    const bo = path.join(root, "bo");
    await mkdir(ana);
    await mkdir(bo);
    const file = path.join(ana, "aux.json");
    await writeFile(file, "before", "utf8");
    await writeFile(path.join(bo, "aux.json"), "untouched", "utf8");

    const pinned = new PinnedStoreFile(file);
    await rename(ana, path.join(root, "aside"));
    await rename(bo, ana);

    await expect(
      writeFileAtomically(pinned.path, "after", pinned.directory.writeOptions()),
    ).rejects.toMatchObject({ name: "StoreFileRefusedError" });
    await expect(readFile(path.join(ana, "aux.json"), "utf8")).resolves.toBe("untouched");
    await expect(readFile(path.join(root, "aside", "aux.json"), "utf8")).resolves.toBe("before");
  });
});
