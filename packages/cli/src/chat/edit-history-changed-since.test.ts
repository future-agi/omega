/** What /undo and /redo of the line chat do with real files, after calls that went through the recording middleware. */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { withBuiltInToolIdentity, type JsonObject, type JsonValue } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createEditHistoryMiddleware,
  forgetOldContent,
  undoKeepsDeletedFile,
} from "./edit-history-recorder.js";
import { describeEditStep, stepEditHistory } from "./edit-history-step.js";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import { askingAsLane } from "./lane-approval-origin.js";
import type { ChatEditDelta, ChatEditReply } from "./types.js";

let root = "";
let undoStack: ChatEditDelta[] = [];
let redoStack: ChatEditDelta[] = [];
let reply: ChatEditReply = { turn: 1 };
let middleware: ReturnType<typeof createEditHistoryMiddleware>;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-changed-since-"));
  undoStack = [];
  redoStack = [];
  reply = { turn: 1 };
  middleware = createEditHistoryMiddleware({
    workspaceRoot: root,
    history: { undoStack, redoStack, reply: () => reply },
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (name: string): string => path.join(root, name);
const read = (name: string): string | undefined =>
  existsSync(at(name)) ? readFileSync(at(name), "utf8") : undefined;
const copies = (): string[] => {
  const directory = at(".omega/undo-copies");
  return existsSync(directory)
    ? readdirSync(directory).map((name) => readFileSync(path.join(directory, name), "utf8"))
    : [];
};

interface CallOptions {
  readonly id?: string;
  /** What the tool answers. A tool that throws gives no result. */
  readonly content?: JsonObject;
  /** Runs between the tool and the end of the call: a formatter, say. */
  readonly hook?: () => void;
  readonly forged?: boolean;
}
/** One tool call: the middleware around what the tool does, then the hooks, then the result. */
const call = async (
  tool: string,
  args: JsonObject,
  act: () => void,
  { id = "w1", content = { ok: true }, hook, forged = false }: CallOptions = {},
): Promise<void> => {
  const context = {
    tool: { name: tool, annotations: forged ? {} : withBuiltInToolIdentity(tool, {}) },
  } as never;
  const result = await middleware.last.wrapToolExecution!(
    { id, name: tool, arguments: args } as never,
    async () => {
      act();
      return { id, name: tool, ok: true, content: content as JsonValue } as never;
    },
    context,
  );
  hook?.();
  await middleware.first.afterTool!(result, context);
};
const write = (name: string, content: string, options?: CallOptions): Promise<void> =>
  call("file_write", { path: name, content }, () => writeFileSync(at(name), content), options);
const edit = (name: string, from: string, to: string, options?: CallOptions): Promise<void> =>
  call(
    "edit_file",
    { path: name, oldString: from, newString: to },
    () => writeFileSync(at(name), readFileSync(at(name), "utf8").replace(from, to)),
    options,
  );
const remove = (name: string, options?: CallOptions): Promise<void> =>
  call("file_delete", { path: name }, () => rmSync(at(name), { recursive: true }), options);
const move = (from: string, to: string, options?: CallOptions): Promise<void> =>
  call(
    "file_move",
    { from, to },
    () => {
      mkdirSync(path.dirname(at(to)), { recursive: true });
      renameSync(at(from), at(to));
    },
    options,
  );
const command = async (line: string): Promise<string> => {
  let text = "";
  const commands = createEditHistorySlashCommands({
    io: { stdout: { write: (chunk: string) => ((text += chunk), true) } },
    json: false,
    workspaceRoot: root,
    undoStack,
    redoStack,
  });
  await commands.find((entry) => entry.name === line.split(" ")[0])!.run(line, undefined as never);
  return text;
};
/** One /undo or /redo of the full-screen chat: all changes of the last answer. */
const whole = (name: "undo" | "redo", force = false): string =>
  describeEditStep(
    name,
    stepEditHistory(
      name,
      { undoStack, redoStack },
      { workspaceRoot: root, wholeReply: true, force },
    )!,
  );
const REFUSED = "the file is not as Omega left it, so nothing was changed";

describe("/undo and /redo of a file somebody changed after Omega's write", () => {
  it.each([
    ["a file it replaced", "old\n"],
    ["a file it created", undefined],
  ])("leave %s alone, and with --force keep a copy first", async (_name, before) => {
    if (before !== undefined) writeFileSync(at("a.txt"), before);
    await write("a.txt", "new\n");
    writeFileSync(at("a.txt"), "new\nmine\n");
    for (let again = 0; again < 2; again += 1) {
      expect(await command("/undo")).toContain(`could not undo a.txt: ${REFUSED}. /undo --force`);
      expect(read("a.txt")).toBe("new\nmine\n");
    }
    expect(copies()).toEqual([]);
    expect(await command("/undo --force")).toMatch(
      /undid edit[^\n]*\n {2}The file had changed\. [^\n]*\.omega\/undo-copies\/\S+-a\.txt\n$/u,
    );
    expect(read("a.txt")).toBe(before);
    expect(copies()).toEqual(["new\nmine\n"]);
    // And the way back.
    writeFileSync(at("a.txt"), "mine again\n");
    expect(await command("/redo")).toContain(`could not redo a.txt: ${REFUSED}. /redo --force`);
    expect(read("a.txt")).toBe("mine again\n");
    const receipt = JSON.parse(await command("/redo --force --json")) as { redo: { copy: string } };
    expect(readFileSync(at(receipt.redo.copy), "utf8")).toBe("mine again\n");
    expect(read("a.txt")).toBe("new\n");
  });

  it("leave a file alone that somebody deleted, and --force brings it back", async () => {
    writeFileSync(at("a.txt"), "old\n");
    await write("a.txt", "new\n");
    rmSync(at("a.txt"));
    expect(await command("/undo")).toContain("it was deleted since, so nothing was changed. /undo --force tries it anyway\n");
    expect(read("a.txt")).toBeUndefined();
    expect(await command("/undo --force")).toContain("restored a.txt");
    expect(read("a.txt")).toBe("old\n");
  });

  it("leave a file alone that somebody made where Omega deleted one", async () => {
    writeFileSync(at("a.txt"), "old\n");
    await remove("a.txt");
    writeFileSync(at("a.txt"), "mine\n");
    expect(await command("/undo")).toContain(REFUSED);
    expect(read("a.txt")).toBe("mine\n");
  });

  it.each(["from.txt", "d/to.txt"])(
    "leave both places of a move alone when %s changed",
    async (changed) => {
      writeFileSync(at("from.txt"), "text\n");
      await move("from.txt", "d/to.txt");
      writeFileSync(at(changed), "mine\n");
      const files = [read("from.txt"), read("d/to.txt")];
      expect(await command("/undo")).toContain(
        `could not undo from.txt, d/to.txt: ${changed}: ${REFUSED}`,
      );
      expect([read("from.txt"), read("d/to.txt")]).toEqual(files);
    },
  );

  it("change nothing when no copy can be kept", async () => {
    await write("a.txt", "new\n");
    writeFileSync(at("a.txt"), "mine\n");
    const elsewhere = mkdtempSync(path.join(tmpdir(), "omega-elsewhere-"));
    mkdirSync(at(".omega"));
    symlinkSync(elsewhere, at(".omega/undo-copies"));
    expect(await command("/undo --force")).toContain("no copy of the file could be kept");
    expect(read("a.txt")).toBe("mine\n");
    expect(readdirSync(elsewhere)).toEqual([]);
    rmSync(elsewhere, { recursive: true });
  });
});

describe("/undo of a file only Omega changed", () => {
  it.each([
    [
      "a formatter ran on it",
      () => write("a.txt", "new", { hook: () => writeFileSync(at("a.txt"), "formatted\n") }),
    ],
    [
      "it was saved again unchanged",
      async () => {
        await write("a.txt", "new\n");
        utimesSync(at("a.txt"), 1, 1);
      },
    ],
    [
      "it was replaced by a file with the same text",
      async () => {
        await write("a.txt", "new\n");
        writeFileSync(at("b.txt"), "new\n");
        renameSync(at("b.txt"), at("a.txt"));
      },
    ],
    ["edit_file changed it", () => edit("a.txt", "old", "new")],
    ["it was deleted", () => remove("a.txt")],
    ["it was moved", () => move("a.txt", "d/a.txt")],
  ])("works when %s", async (_name, change) => {
    writeFileSync(at("a.txt"), "old\n");
    await change();
    const after = [read("a.txt"), read("d/a.txt")];
    expect(await command("/undo")).toContain("restored a.txt");
    expect([read("a.txt"), read("d/a.txt")]).toEqual(["old\n", undefined]);
    expect(await command("/redo")).toContain("redid edit");
    expect([read("a.txt"), read("d/a.txt")]).toEqual(after);
    expect(await command("/undo")).toContain("restored a.txt");
    expect([read("a.txt"), read("d/a.txt")]).toEqual(["old\n", undefined]);
  });

  it("gives back the exact bytes, and the file mode of a deleted file", async () => {
    const bytes = Buffer.from([0, 255, 13, 10, 0xc3, 0x28]);
    writeFileSync(at("a.bin"), bytes);
    chmodSync(at("a.bin"), 0o750);
    const { mode } = statSync(at("a.bin"));
    await remove("a.bin");
    await command("/undo");
    expect(readFileSync(at("a.bin")).equals(bytes)).toBe(true);
    expect(statSync(at("a.bin")).mode).toBe(mode);
  });

  it("brings back the file a move or a copy wrote over", async () => {
    for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(at(name), `${name}\n`);
    await move("a.txt", "b.txt");
    await call("file_move", { from: "b.txt", to: "c.txt", copy: true }, () =>
      copyFileSync(at("b.txt"), at("c.txt")),
    );
    expect(read("c.txt")).toBe("a.txt\n");
    expect(await command("/undo")).toContain("restored c.txt");
    expect(await command("/undo")).toContain("restored a.txt, restored b.txt");
    expect(["a.txt", "b.txt", "c.txt"].map(read)).toEqual(["a.txt\n", "b.txt\n", "c.txt\n"]);
  });

  it("steps back through two writes, and stops at a change made between them", async () => {
    await write("a.txt", "one\n");
    await write("a.txt", "two\n");
    await command("/undo");
    expect(read("a.txt")).toBe("one\n");
    await command("/undo");
    expect(read("a.txt")).toBeUndefined();

    await write("b.txt", "one\n");
    writeFileSync(at("b.txt"), "one\nmine\n");
    await write("b.txt", "two\n");
    await command("/undo");
    expect(read("b.txt")).toBe("one\nmine\n");
    expect(await command("/undo")).toContain(REFUSED);
    expect(read("b.txt")).toBe("one\nmine\n");
  });

  it("knows a file that is named in another way, past a link", async () => {
    writeFileSync(at("a.txt"), "old\n");
    symlinkSync(at("a.txt"), at("link.txt"));
    await write("link.txt", "new\n");
    await edit("a.txt", "new", "new, edited");
    await command("/undo");
    await command("/undo");
    expect(read("a.txt")).toBe("old\n");
  });

  describe("through a link", () => {
    /** What is at each name: a text, a link, or nothing. */
    const now = (...names: string[]): (string | undefined)[] =>
      names.map((name) =>
        lstatSync(at(name), { throwIfNoEntry: false })?.isSymbolicLink() ? "link" : read(name),
      );
    const copy = (from: string, to: string): Promise<void> =>
      call("file_move", { from, to, copy: true, overwrite: true }, () =>
        copyFileSync(at(from), at(to)),
      );
    beforeEach(() => {
      writeFileSync(at("a.txt"), "old\n");
      symlinkSync(at("a.txt"), at("link.txt"));
    });

    it("holds what a copy wrote over", async () => {
      writeFileSync(at("b.txt"), "b\n");
      await copy("b.txt", "link.txt");
      expect(now("a.txt", "link.txt")).toEqual(["b\n", "link"]);
      expect(await command("/undo")).toContain("restored a.txt");
      expect(now("a.txt", "link.txt")).toEqual(["old\n", "link"]);
      await command("/redo");
      expect(now("a.txt", "link.txt")).toEqual(["b\n", "link"]);
    });

    it.each([
      ["in one step", (name: "undo" | "redo") => Promise.resolve(whole(name))],
      [
        "one by one",
        async (name: "undo" | "redo") => `${await command(`/${name}`)}${await command(`/${name}`)}`,
      ],
    ])("deletes the file again and not the link, %s", async (_how, step) => {
      await write("link.txt", "new\n");
      await remove("a.txt");
      expect(await step("undo")).toMatch(/restored a\.txt/u);
      expect(now("a.txt", "link.txt")).toEqual(["old\n", "link"]);
      expect(await step("redo")).toMatch(/removed a\.txt/u);
      expect(now("a.txt", "link.txt")).toEqual([undefined, "link"]);
      await step("undo");
      expect(now("a.txt", "link.txt")).toEqual(["old\n", "link"]);
    });

    it("takes a new file away and not the link somebody made to it", async () => {
      await write("new.txt", "new\n");
      symlinkSync(at("new.txt"), at("other.txt"));
      await edit("other.txt", "new", "newer");
      expect(whole("undo")).toContain("removed new.txt");
      expect(now("new.txt", "other.txt")).toEqual([undefined, "link"]);
    });

    it("knows the file when the link leads nowhere by now", async () => {
      await write("a.txt", "new\n");
      await edit("link.txt", "new", "newer");
      await remove("a.txt");
      expect(whole("undo")).toContain("restored a.txt");
      expect(now("a.txt", "link.txt")).toEqual(["old\n", "link"]);
    });

    it("leaves a link alone that somebody put in the place of the file, with --force too", async () => {
      writeFileSync(at("b.txt"), "new\n");
      await write("a.txt", "new\n");
      rmSync(at("a.txt"));
      symlinkSync(at("b.txt"), at("a.txt"));
      expect(whole("undo")).toContain("couldn't undo a.txt");
      expect(whole("undo", true)).toContain("couldn't undo a.txt");
      expect(now("a.txt", "b.txt")).toEqual(["link", "new\n"]);
    });
  });

  it("is only of Omega's own tools, and not of a background lane", async () => {
    await write("a.txt", "new\n", { forged: true });
    await call("terminal_exec", { command: "x" }, () => writeFileSync(at("b.txt"), "x\n"));
    await askingAsLane({ grants: new Set() } as never, () => write("c.txt", "lane\n"));
    expect(await command("/undo")).toContain("Nothing to undo");
    expect(await command("/undo")).toContain(
      "What a shell command changed, /rewind --files or git",
    );
    expect([read("a.txt"), read("b.txt"), read("c.txt")]).toEqual(["new\n", "x\n", "lane\n"]);
  });
});

describe("what /undo cannot take back", () => {
  it("is named with the reason, and the next /undo goes on with the change before it", async () => {
    mkdirSync(at("folder"));
    writeFileSync(at("folder/x.txt"), "x\n");
    writeFileSync(at("large.txt"), "");
    truncateSync(at("large.txt"), 64 * 1024 * 1024 + 1);
    symlinkSync(at("folder/x.txt"), at("link.txt"));
    await write("a.txt", "new\n");
    await remove("folder");
    await remove("large.txt");
    await remove("link.txt");
    for (const [name, why] of [
      ["link.txt", "it is a link"],
      ["large.txt", "it is larger than 64 MB"],
      ["folder", "it is a folder"],
    ]) {
      const said = await command("/undo");
      expect(said).toContain(`could not undo ${name}: ${why}, so nothing was changed`);
      expect(said).not.toContain("--force");
    }
    expect(await command("/undo")).toContain("removed a.txt");
    expect(await command("/undo")).toContain("Nothing to undo");
  });

  it("is a change something else made too while the tool ran, without --force", async () => {
    writeFileSync(at("a.txt"), "old\n");
    // The tool replaced a text that was not there when Omega looked.
    const previousSha256 = createHash("sha256").update("mine\n").digest("hex");
    await write("a.txt", "new\n", { content: { ok: true, evidence: { previousSha256 } } });
    expect(await command("/undo")).toMatch(
      /something else changed it while Omega did.*\/undo --force/u,
    );
    expect(read("a.txt")).toBe("new\n");
    await command("/undo --force");
    expect([read("a.txt"), ...copies()]).toEqual(["old\n", "new\n"]);
  });

  it("is a change of a call that failed, without --force", async () => {
    writeFileSync(at("a.txt"), "old\n");
    const failed = call("file_write", { path: "a.txt", content: "new\n" }, () => {
      writeFileSync(at("a.txt"), "ne");
      throw new Error("no space left");
    });
    await expect(failed).rejects.toThrow("no space left");
    expect(await command("/undo")).toMatch(/could not undo a\.txt: .*\/undo --force/u);
    expect(read("a.txt")).toBe("ne");
    expect(await command("/undo --force")).toContain("restored a.txt");
    expect(read("a.txt")).toBe("old\n");
  });

  it("is a change whose content had to go because too much came after it; the last one always stays", () => {
    const kept = (name: string): ChatEditDelta => ({
      path: name,
      before: "",
      after: "",
      beforeBytes: new Uint8Array(600),
    });
    const stack = [kept("a"), kept("b"), kept("c")];
    forgetOldContent(stack, 1_300);
    expect(stack.map((one) => one.cannotUndo !== undefined)).toEqual([true, false, false]);
    expect(stack[0]).not.toHaveProperty("beforeBytes");
    forgetOldContent(stack, 100);
    expect(stack.map((one) => one.cannotUndo !== undefined)).toEqual([true, true, false]);
  });
});

describe("the file of a delete card", () => {
  it("can be brought back only when /undo would hold it", () => {
    writeFileSync(at("a.txt"), "a\n");
    mkdirSync(at("folder"));
    mkdirSync(at(".git"));
    writeFileSync(at(".git/config"), "x\n");
    symlinkSync(at("a.txt"), at("link.txt"));
    writeFileSync(at("large.txt"), "");
    truncateSync(at("large.txt"), 64 * 1024 * 1024 + 1);
    const outside = mkdtempSync(path.join(tmpdir(), "omega-outside-"));
    writeFileSync(path.join(outside, "o.txt"), "o\n");
    symlinkSync(outside, at("out"));
    const names = ["a.txt", "./a.txt", at("a.txt")];
    expect(names.map((name) => undoKeepsDeletedFile(root, name))).toEqual([true, true, true]);
    for (const name of [
      "missing.txt",
      "folder",
      ".git/config",
      "link.txt",
      "large.txt",
      "out/o.txt",
      path.join(outside, "o.txt"),
    ])
      expect([name, undoKeepsDeletedFile(root, name)]).toEqual([name, false]);
    rmSync(outside, { recursive: true });
  });
});

describe("/redo after a write that never happened", () => {
  it.each([
    ["one refused write", ["refused"], true],
    ["two refused writes", ["refused", "refused"], true],
    ["a refused and a good write", ["refused", "good"], false],
    ["a good and a refused write", ["good", "refused"], false],
  ])("%s: is kept only when nothing was written", async (_name, writes, kept) => {
    writeFileSync(at("a.txt"), "old\n");
    await write("a.txt", "new\n");
    await command("/undo");
    for (const [index, what] of writes.entries()) {
      const name = `f${index}.txt`;
      // Some servers give every call of an answer the same id.
      if (what === "good") await write(name, "x\n", { id: "same" });
      else
        await call("file_write", { path: name, content: "x\n" }, () => {}, {
          id: "same",
          content: { ok: false, error: "Not written" },
        });
    }
    expect(undoStack.map((one) => one.path)).toEqual(
      writes.flatMap((what, index) => (what === "good" ? [`f${index}.txt`] : [])),
    );
    expect(await command("/redo")).toContain(
      kept ? "re-applied the change to a.txt" : "Nothing to redo",
    );
    expect(read("a.txt")).toBe(kept ? "new\n" : "old\n");
  });
});

describe("/undo and /redo of a whole answer", () => {
  it("say how many files went back, name a few of them, and bring all of them again in one step", async () => {
    writeFileSync(at("old.txt"), "old\n");
    const made = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];
    for (const name of made) await write(name, `${name}\n`);
    await edit("old.txt", "old", "new");
    await edit("old.txt", "new", "newer");
    expect(whole("undo")).toBe(
      "↩ undid 6 file changes: restored old.txt; removed e.txt, d.txt and 3 more · /redo to reapply",
    );
    expect([...made, "old.txt"].map(read)).toEqual([...made.map(() => undefined), "old\n"]);
    expect(whole("redo")).toBe(
      "↪ redid 6 file changes: reapplied a.txt, b.txt, c.txt and 3 more",
    );
    expect([...made, "old.txt"].map(read)).toEqual([...made.map((name) => `${name}\n`), "newer\n"]);
  });

  it("leave a file alone that something else changed between two of its edits, and take the others back", async () => {
    writeFileSync(at("a.txt"), "one\n");
    await edit("a.txt", "one", "two");
    writeFileSync(at("a.txt"), "two\nshell\n");
    await edit("a.txt", "two", "three");
    await write("b.txt", "new\n");
    expect(whole("undo")).toMatch(
      /^↩ undid 1 file change: removed b\.txt · left alone: a\.txt: something else changed it between two of Omega's changes/u,
    );
    expect([read("a.txt"), read("b.txt")]).toEqual(["three\nshell\n", undefined]);
    expect(whole("undo", true)).toContain("undid 1 file change: restored a.txt");
    expect([read("a.txt"), ...copies()]).toEqual(["one\n", "three\nshell\n"]);
  });

  it("take back what a running answer has done so far, and what it does after that too", async () => {
    writeFileSync(at("a.txt"), "one\n");
    await edit("a.txt", "one", "two");
    whole("undo");
    expect(read("a.txt")).toBe("one\n");
    await edit("a.txt", "one", "three");
    whole("undo");
    expect(read("a.txt")).toBe("one\n");
  });

  it("follow a file through a write, a move and a delete", async () => {
    writeFileSync(at("a.txt"), "old\n");
    await write("a.txt", "new\n");
    await move("a.txt", "b.txt");
    await edit("b.txt", "new", "newer");
    await remove("b.txt");
    expect(whole("undo")).toContain("restored a.txt");
    expect([read("a.txt"), read("b.txt")]).toEqual(["old\n", undefined]);
    expect(whole("redo")).toContain("removed a.txt");
    expect([read("a.txt"), read("b.txt")]).toEqual([undefined, undefined]);
    whole("undo");
    expect(read("a.txt")).toBe("old\n");
  });

  it("stop at the answer before", async () => {
    await write("a.txt", "one\n");
    reply = { turn: 2 };
    await write("b.txt", "two\n");
    expect(whole("undo")).toContain("removed b.txt");
    expect([read("a.txt"), read("b.txt")]).toEqual(["one\n", undefined]);
  });
});
