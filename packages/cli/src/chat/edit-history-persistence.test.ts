import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  beginReply,
  commandsOfReply,
  editBatchOf,
  noteFilesThatCome,
  recordSavedFile,
  restoreEditHistory,
  serializeEditHistory,
} from "./edit-history-recorder.js";
import { stepEditHistory } from "./edit-history-step.js";
import type { ChatEditDelta, ChatEditReply } from "./types.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-saved-undo-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (name: string) => path.join(root, name);
const stacks = () => ({ undoStack: [] as ChatEditDelta[], redoStack: [] as ChatEditDelta[] });
type Stacks = ReturnType<typeof stacks>;
const step = (command: "undo" | "redo", history: Stacks) =>
  stepEditHistory(command, history, { workspaceRoot: root, wholeReply: true, force: false });

/** Files that one message wrote, as a team of agents leaves them. */
function written(history: Stacks, reply: ChatEditReply, files: Record<string, string | Buffer>) {
  const done = noteFilesThatCome({ ...history, reply: () => reply }, root, Object.keys(files));
  for (const [name, content] of Object.entries(files)) writeFileSync(at(name), content);
  done();
}

/** The chat is closed and opened again. `change`: what the store makes of the text it writes. */
function reopened(history: Stacks, change = (text: string) => text): Stacks {
  const opened = stacks();
  const saved = JSON.parse(change(JSON.stringify(serializeEditHistory(history)))) as unknown;
  expect(restoreEditHistory(saved, opened)).toBe(true);
  return opened;
}

describe("/undo and /redo after the chat was closed and opened again", () => {
  it("takes back all files of the last message, then those of the one before, and brings them back", () => {
    const history = stacks();
    const bytes = Buffer.from([0, 255, 200, 10]);
    writeFileSync(at("a.txt"), "ä old\n");
    writeFileSync(at("b.bin"), bytes);
    written(history, beginReply(1, "first"), { "a.txt": "one\n" });
    written(history, beginReply(2, "second"), { "a.txt": "two\n", "b.bin": Buffer.from([1, 254]) });

    const opened = reopened(history);
    expect(opened.undoStack.map((edit) => edit.reply?.asked)).toEqual([
      "first",
      "second",
      "second",
    ]);
    expect(opened.undoStack[1]!.reply).toBe(opened.undoStack[2]!.reply);
    expect(editBatchOf(opened.undoStack[1]!)).toBe(editBatchOf(opened.undoStack[2]!));
    expect(editBatchOf(opened.undoStack[0]!)).not.toBe(editBatchOf(opened.undoStack[1]!));

    expect(step("undo", opened)?.written).toHaveLength(2);
    expect(readFileSync(at("a.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(at("b.bin"))).toEqual(bytes);

    const again = reopened(opened);
    step("undo", again);
    expect(readFileSync(at("a.txt"), "utf8")).toBe("ä old\n");
    step("redo", again);
    step("redo", reopened(again));
    expect(readFileSync(at("a.txt"), "utf8")).toBe("two\n");
    expect(readFileSync(at("b.bin"))).toEqual(Buffer.from([1, 254]));
  });

  it("leaves a file alone that was changed while the chat was closed", () => {
    const history = stacks();
    written(history, beginReply(1, "x"), { "a.txt": "made\n" });
    writeFileSync(at("a.txt"), "my own work\n");
    expect(step("undo", reopened(history))?.left).toHaveLength(1);
    expect(readFileSync(at("a.txt"), "utf8")).toBe("my own work\n");
  });

  it("never writes back a text in which the store masked a key", () => {
    const history = stacks();
    writeFileSync(at(".env"), "KEY=sk-very-secret\n");
    writeFileSync(at("other.txt"), "old\n");
    written(history, beginReply(1, "x"), { "other.txt": "new\n" });
    written(history, beginReply(2, "y"), { ".env": "KEY=\n" });

    const opened = reopened(history, (text) => text.replaceAll("sk-very-secret", "[masked]"));
    expect(step("undo", opened)?.left[0]?.why).toContain("holds a key");
    expect(readFileSync(at(".env"), "utf8")).toBe("KEY=\n");
    step("undo", opened);
    expect(readFileSync(at("other.txt"), "utf8")).toBe("old\n");
  });

  it("needs a new yes for a file outside the open folder", () => {
    const history = stacks();
    mkdirSync(at("project"));
    writeFileSync(at("out.txt"), "new");
    recordSavedFile(
      history,
      at("project"),
      { path: at("out.txt"), before: "old", after: "new", outside: true },
      1,
    );
    const left = stepEditHistory("undo", reopened(history), {
      workspaceRoot: at("project"),
      wholeReply: true,
      force: true,
    });
    expect(left?.left[0]?.why).toContain("outside the open folder");
    expect(readFileSync(at("out.txt"), "utf8")).toBe("new");
  });

  it("saves the newest changes when all together are too large, and names the older ones", () => {
    const history = stacks();
    const text = "x".repeat(400);
    for (const [index, name] of ["a", "b", "c"].entries())
      written(history, beginReply(index + 1, name), { [name]: text });

    const saved = serializeEditHistory(history, 900);
    expect(JSON.stringify(saved).split(text)).toHaveLength(3);
    const opened = stacks();
    restoreEditHistory(saved, opened);
    expect(opened.undoStack.map((edit) => edit.cannotUndo !== undefined)).toEqual([
      true,
      false,
      false,
    ]);
    expect(history.undoStack.every((edit) => edit.cannotUndo === undefined)).toBe(true);
  });

  it("knows the commands of a message, and counts a new message as newer", () => {
    const reply = { ...beginReply(1, "x"), nth: 9_000 };
    const history = stacks();
    written(history, reply, { "a.txt": "made\n" });
    const saved = JSON.stringify(serializeEditHistory(history)).replace(
      '"commands":[]',
      '"commands":["make"]',
    );
    const opened = stacks();
    restoreEditHistory(JSON.parse(saved), opened);
    expect(commandsOfReply(opened.undoStack[0]!.reply)).toEqual(["make"]);
    expect(beginReply(2, "y").nth).toBeGreaterThan(9_000);
  });

  it.each([
    undefined,
    null,
    [],
    { protocol: "omega-chat-edit-history/v2", undo: [], redo: [], replies: [] },
    { protocol: "omega-chat-edit-history/v1", undo: [{ sides: [] }], redo: [], replies: [] },
    {
      protocol: "omega-chat-edit-history/v1",
      undo: [{ sides: [{ path: "a" }], reply: 4 }],
      redo: [],
      replies: [],
    },
    { protocol: "omega-chat-edit-history/v1", undo: [], redo: [], replies: [{ turn: "1" }] },
  ])("changes nothing for a value that is not of this form: %j", (value) => {
    const target = stacks();
    written(target, beginReply(1, "x"), { "a.txt": "made\n" });
    expect(restoreEditHistory(value, target)).toBe(false);
    expect(target.undoStack).toHaveLength(1);
  });
});
