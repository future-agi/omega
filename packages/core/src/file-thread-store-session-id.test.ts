import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { FileThreadStore } from "./thread-memory.js";

it("rejects unpaired surrogates before filesystem operations, even for empty requests", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-session-id-"));
  try {
    const store = new FileThreadStore({ directory: path.join(root, "threads") });
    for (const id of ["fixture\uD800", "fixture\uDC00"]) {
      const error = new TypeError("Session id must be a well-formed Unicode string");
      for (const operation of [() => store.load(id), () => store.load(id, { limit: 0 }),
        () => store.append(id, []), () => store.append(id, [{ role: "user", content: "fixture" }]),
        () => store.popLast(id, 0), () => store.popLast(id, 1), () => store.clear(id)]) {
        await expect(operation()).rejects.toEqual(error);
      }
    }
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retains distinct UTF-8 filenames for astral and replacement characters", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-session-id-"));
  try {
    const store = new FileThreadStore({ directory });
    const ids = ["fixture\u{10000}", "fixture�"];
    for (const id of ids) await store.append(id, [{ role: "user", content: id }]);
    expect((await readdir(directory)).sort()).toEqual(ids.map(id => `${createHash("sha256").update(id).digest("hex")}.jsonl`).sort());
    for (const id of ids) expect(await store.load(id)).toEqual([{ role: "user", content: id }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
