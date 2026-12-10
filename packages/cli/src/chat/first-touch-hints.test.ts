import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FIRST_TOUCH_HINTS,
  fileFirstTouchHintStore,
  firstTouchHintsFilePath,
  memoryFirstTouchHintStore,
  parseFiredHints,
  renderHintLine,
  selectFirstTouchHint,
  isFileWritingToolCard
} from "./first-touch-hints.js";
import { CHAT_COMMAND_PALETTE } from "./command-palette.js";
import { unifiedDiff } from "@omega/core";
import { previewToolResult } from "./tui/tool-output-preview.js";
import { filesTouchedInDiffs } from "./tui/turn-summary.js";

const REGISTRY: ReadonlyArray<readonly [string, string]> = [
  ["/undo", "revert the agent's most recent file edit this session"],
  ["/diff", "show recent agent edits from this session"],
];

describe("selectFirstTouchHint", () => {
  it("fires the file-edited hint for a user who has never used /undo", () => {
    const hint = selectFirstTouchHint({
      fork: "file-edited",
      used: new Set(),
      fired: new Set(),
      registry: REGISTRY,
    });
    expect(hint?.id).toBe("file-edited-undo");
    expect(hint?.command).toBe("/undo");
    expect(hint?.text).toBe(
      "tip: this reply changed files — try /undo: revert the agent's most recent file edit this session",
    );
  });

  it("does not fire when the command was already used", () => {
    expect(
      selectFirstTouchHint({ fork: "file-edited", used: new Set(["/undo"]), fired: new Set(), registry: REGISTRY }),
    ).toBeUndefined();
  });

  it("does not fire when the hint already fired", () => {
    expect(
      selectFirstTouchHint({
        fork: "file-edited",
        used: new Set(),
        fired: new Set(["file-edited-undo"]),
        registry: REGISTRY,
      }),
    ).toBeUndefined();
  });

  it("skips a hint whose command no longer exists in the registry (rot guard)", () => {
    expect(
      selectFirstTouchHint({ fork: "file-edited", used: new Set(), fired: new Set(), registry: [["/diff", "x"]] }),
    ).toBeUndefined();
  });

  it("splices the LIVE registry summary so the copy can't drift", () => {
    const hint = selectFirstTouchHint({
      fork: "file-edited",
      used: new Set(),
      fired: new Set(),
      registry: [["/undo", "brand new summary"]],
    });
    expect(hint?.text).toBe("tip: this reply changed files — try /undo: brand new summary");
  });

  it("every shipped hint points at a real palette command", () => {
    const tokens = new Set(CHAT_COMMAND_PALETTE.map(([n]) => n.split(/\s+/)[0]!.toLowerCase()));
    for (const def of FIRST_TOUCH_HINTS) {
      expect(tokens.has(def.command.toLowerCase())).toBe(true);
    }
  });

  it("renderHintLine composes lead, command, and summary", () => {
    expect(renderHintLine("did a thing", "/x", "does x")).toBe("tip: did a thing — try /x: does x");
  });
});

describe("parseFiredHints", () => {
  it("reads the id array", () => {
    expect([...parseFiredHints('{"fired":["a","b"]}')].sort()).toEqual(["a", "b"]);
  });
  it("tolerates corrupt / wrong-shape bodies", () => {
    expect(parseFiredHints("not json")).toEqual(new Set());
    expect(parseFiredHints('{"fired":"nope"}')).toEqual(new Set());
    expect(parseFiredHints('{"fired":[1,2,""]}')).toEqual(new Set());
  });
});

describe("memoryFirstTouchHintStore", () => {
  it("records fired ids in-process without persistence", () => {
    const store = memoryFirstTouchHintStore(["seed"]);
    expect(store.persistent).toBe(false);
    expect(store.load().has("seed")).toBe(true);
    expect(store.markFired("file-edited-undo")).toBe(true);
    expect(store.load().has("file-edited-undo")).toBe(true);
  });
});

describe("fileFirstTouchHintStore", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-fth-"));
    file = path.join(dir, "chat-first-touch-hints.json");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("persists a fired id across store instances", () => {
    const store = fileFirstTouchHintStore(file);
    expect(store.persistent).toBe(true);
    expect(store.load().size).toBe(0);
    expect(store.markFired("file-edited-undo")).toBe(true);
    expect(fileFirstTouchHintStore(file).load().has("file-edited-undo")).toBe(true);
  });

  it("writes an owner-only (0600) file", () => {
    const store = fileFirstTouchHintStore(file);
    store.markFired("x");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("recovers from a corrupt file as an empty set", () => {
    writeFileSync(file, "{{corrupt", { mode: 0o600 });
    const store = fileFirstTouchHintStore(file);
    expect(store.load().size).toBe(0);
    expect(store.markFired("y")).toBe(true);
    expect(store.load().has("y")).toBe(true);
  });

  it("honors OMEGA_HOME for the file path", () => {
    expect(firstTouchHintsFilePath({ OMEGA_HOME: "/tmp/omega-home" } as NodeJS.ProcessEnv)).toBe(
      path.join("/tmp/omega-home", "chat-first-touch-hints.json"),
    );
  });
});

/**
 * GATE-CT-013 — `/review` ended a run that edited nothing with "this reply changed files — try
 * /undo". The hint's own selection was correct; its TRIGGER was not. It counted any tool output that
 * parsed as a unified diff, and a diff in a card is not evidence of a write.
 */
describe("which tool cards count as a file edit", () => {
  it("counts the structured writer", () => {
    expect(isFileWritingToolCard({ name: "edit_file" })).toBe(true);
  });

  // GATE-CT-017 — the false negative the GATE-CT-013 fix left: creating a file changes files, and
  // the hint was silent on every new-file creation because only `edit_file` was listed.
  it("counts the new-file writer too", () => {
    expect(isFileWritingToolCard({ name: "file_write" })).toBe(true);
  });

  it("fires the fork for a real file_write card, end to end", () => {
    // The exact chain App.tsx runs at settle: the tool result -> the card output -> the diff scan.
    // Built from the REAL producers (core's unifiedDiff, which file_write returns as evidence.diff)
    // so this cannot pass on a fixture the product does not actually emit.
    const diff = unifiedDiff("note.txt", "", "ok\n");
    const card = previewToolResult({
      name: "file_write",
      ok: true,
      content: { path: "note.txt", bytes: 3, evidence: { path: "note.txt", diff } }
    } as unknown as Parameters<typeof previewToolResult>[0]);

    expect(isFileWritingToolCard({ name: "file_write" })).toBe(true);
    expect(filesTouchedInDiffs([card.output])).toEqual(["note.txt"]);

    // And the hint the fork then selects is the one the operator was missing.
    const hint = selectFirstTouchHint({ fork: "file-edited", used: new Set(), fired: new Set() });
    expect(hint?.command).toBe("/undo");
    expect(hint?.text).toContain("this reply changed files");
  });

  it("counts NOTHING for a declined or failed file_write", () => {
    // A decline and a failure both arrive as ToolResult.error, so the card carries no diff and the
    // trigger reads no touched file — the write never happened and /undo has nothing to revert.
    for (const error of [
      "Declined: the operator declined the write to note.txt.",
      "Sandbox path escapes root: ../note.txt"
    ]) {
      const card = previewToolResult({ name: "file_write", ok: false, error } as unknown as Parameters<typeof previewToolResult>[0]);
      expect(filesTouchedInDiffs([card.output]), error).toEqual([]);
    }
  });

  it("does not count a tool that merely PRINTS a diff", () => {
    // `shell` running `git diff`, and a review that quotes the diff it reviewed: both produce a
    // unified diff having changed nothing. Either one used to fire the hint.
    for (const name of ["shell", "grep", "find_files", "fetch_url", "read_file"]) {
      expect(isFileWritingToolCard({ name }), name).toBe(false);
    }
  });

  it("stays SILENT for an unknown tool rather than claiming an edit", () => {
    expect(isFileWritingToolCard({ name: "some_future_writer" })).toBe(false);
    expect(isFileWritingToolCard({})).toBe(false);
    expect(isFileWritingToolCard(undefined)).toBe(false);
  });
});
