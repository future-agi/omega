import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import {
  editHistoryConflict,
  editHistoryStackOrder,
  readEditHistoryFile,
} from "./edit-history-check.js";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import type { ChatEditDelta } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("editHistoryStackOrder", () => {
  it("undo takes the newest top first and falls back to the other history", () => {
    expect(editHistoryStackOrder("undo", 3, 1)).toEqual(["structured", "turn"]);
    expect(editHistoryStackOrder("undo", 1, 3)).toEqual(["turn", "structured"]);
  });

  it("redo takes the entry undone last (the older top) first", () => {
    expect(editHistoryStackOrder("redo", 2, 1)).toEqual(["turn", "structured"]);
    expect(editHistoryStackOrder("redo", 1, 2)).toEqual(["structured", "turn"]);
  });

  it("names only the histories that hold an entry", () => {
    expect(editHistoryStackOrder("undo", undefined, undefined)).toEqual([]);
    expect(editHistoryStackOrder("undo", 4, undefined)).toEqual(["structured"]);
    expect(editHistoryStackOrder("redo", undefined, 4)).toEqual(["turn"]);
  });
});

describe("editHistoryConflict", () => {
  const delta: ChatEditDelta = { path: "a.txt", before: null, after: "x\n" };
  it("undo expects the edit's result and redo the content before it, a missing file included", () => {
    expect(editHistoryConflict("undo", delta, "x\n")).toBeUndefined();
    expect(editHistoryConflict("undo", delta, null)).toBe(
      "file changed since this edit, not undoing",
    );
    expect(editHistoryConflict("redo", delta, null)).toBeUndefined();
    expect(editHistoryConflict("redo", delta, "y\n")).toBe(
      "file changed since the undo, not redoing",
    );
  });
});

describe("line-mode /undo and /redo on a real sandbox", () => {
  it("removes a file the edit created and brings it back, reading a missing file as missing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-edit-history-check-"));
    roots.push(root);
    const sandbox = new LocalSandbox({ mode: "local", root });
    await writeFile(path.join(root, "made.txt"), "made\n");
    expect(
      await readEditHistoryFile((target) => sandbox.readFile(target), "absent.txt"),
    ).toBeNull();
    const undoStack: ChatEditDelta[] = [{ path: "made.txt", before: null, after: "made\n" }];
    const redoStack: ChatEditDelta[] = [];
    const out: string[] = [];
    const [undo, redo] = createEditHistorySlashCommands<unknown>({
      io: {
        stdout: {
          write: (value: string) => {
            out.push(value);
            return true;
          },
        },
      },
      json: false,
      sandbox,
      undoStack,
      redoStack,
    });
    await undo!.run("/undo", undefined);
    await expect(readFile(path.join(root, "made.txt"), "utf8")).rejects.toThrow();
    await redo!.run("/redo", undefined);
    expect(await readFile(path.join(root, "made.txt"), "utf8")).toBe("made\n");
    expect(out.join("")).not.toContain("could not");
  });
});
