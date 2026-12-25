/** The question before /undo in the line chat, with real files and calls that went through the recording middleware. */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withBuiltInToolIdentity, type JsonObject } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { beginReply, createEditHistoryMiddleware } from "./edit-history-recorder.js";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import type { ChatEditDelta, ChatEditReply } from "./types.js";
import { UNDO_PLAN_CHANGED, planUndo } from "./undo-plan.js";

let root = "";
let undoStack: ChatEditDelta[] = [];
let redoStack: ChatEditDelta[] = [];
let message: ChatEditReply;
let tools: ReturnType<typeof createEditHistoryMiddleware>;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-undo-question-"));
  [undoStack, redoStack] = [[], []];
  message = beginReply(1, "first message");
  const history = { undoStack, redoStack, reply: () => message };
  tools = createEditHistoryMiddleware({ workspaceRoot: root, history });
  for (const name of ["a", "b", "c", "d", "gone", "old"]) put(name, `${name} before`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (name: string): string => path.join(root, name);
const put = (name: string, text: string): void => writeFileSync(at(name), text);
const files = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name }) => [name, readFileSync(at(name), "utf8")]),
  );

async function call(tool: string, args: JsonObject, act: () => void = () => {}): Promise<void> {
  const context = { tool: { name: tool, annotations: withBuiltInToolIdentity(tool, {}) } } as never;
  const run = { id: "call", name: tool, arguments: args } as never;
  const result = await tools.last.wrapToolExecution!(
    run,
    async () => {
      act();
      return { id: "call", name: tool, ok: true, content: { ok: true } } as never;
    },
    context,
  );
  await tools.first.afterTool!(result, context);
}
const write = (name: string, text = `${name} after`): Promise<void> =>
  call("file_write", { path: name, content: text }, () => put(name, text));
const shell = (command: string, args?: string[]): Promise<void> =>
  call("terminal_exec", { command, ...(args === undefined ? {} : { args }) });

/** Four files changed, one new, one deleted. */
async function sixFiles(): Promise<void> {
  for (const name of ["a", "b", "c", "d", "made"]) await write(name);
  await call("file_delete", { path: "gone" }, () => rmSync(at("gone")));
}

/** Sends a line. `answer` is what the person types at the question; a script has none. */
async function send(line: string, answer?: string | (() => string | undefined), json = false) {
  const asked: string[] = [];
  let said = "";
  const commands = createEditHistorySlashCommands({
    io: { stdout: { write: (text: string) => Boolean((said += text)) } },
    json,
    workspaceRoot: root,
    undoStack,
    redoStack,
    getLastMessage: () => message,
    ...(answer === undefined
      ? {}
      : {
          ask: async (question: string) => {
            asked.push(question);
            return typeof answer === "string" ? answer : answer();
          },
        }),
  });
  await commands.find((command) => command.match?.(line))!.run(line, undefined as never);
  return { asked, said: said.trim() };
}

describe("/undo of the last message", () => {
  it("says in one line what it takes back, does it on Enter, and /redo brings all of it", async () => {
    const before = files();
    await sixFiles();
    const after = files();
    const { asked, said } = await send("/undo", "");
    expect(asked).toEqual([
      "\n  6 files of your last message: 4 changed, 1 new, 1 deleted. Take back?\n  Enter yes · n no\n",
    ]);
    expect(said).toMatch(/^↩ undid 6 file changes: .* · \/redo to reapply$/u);
    expect(files()).toEqual(before);
    expect((await send("/redo", "")).asked).toEqual([]);
    expect(files()).toEqual(after);
  });

  it.each(["n", "no", "0", "2", "please add a test"])("changes nothing on %j", async (answer) => {
    await sixFiles();
    const after = files();
    const { said } = await send("/undo", answer);
    expect(said).toMatch(/^Nothing was taken back\./u);
    expect(said.includes("send it again")).toBe(answer === "please add a test");
    expect(files()).toEqual(after);
    expect((await send("/undo", "y")).said).toContain("undid 6 file changes");
  });

  it("changes nothing when no answer comes", async () => {
    await sixFiles();
    const after = files();
    expect((await send("/undo", () => undefined)).said).toBe("Nothing was taken back.");
    expect(files()).toEqual(after);
  });

  it("takes one file back without a question and says so", async () => {
    await write("a");
    const { asked, said } = await send("/undo", "n");
    expect(asked).toEqual([]);
    expect(said).toBe("↩ undid 1 file change: restored a · /redo to reapply");
    expect(files().a).toBe("a before");
  });

  it("counts a moved file once", async () => {
    await call("file_move", { from: "old", to: "new" }, () => renameSync(at("old"), at("new")));
    await write("a");
    const { asked } = await send("/undo", "");
    expect(asked[0]).toContain("2 files of your last message: 1 changed, 1 moved. Take back?");
    expect(files()).toMatchObject({ a: "a before", old: "old before" });
    expect(existsSync(at("new"))).toBe(false);
  });
});

describe("a file that changed since", () => {
  const mine = "a after, and mine";
  beforeEach(async () => {
    await sixFiles();
    put("a", mine);
  });

  it("is named, and stays as it is on Enter", async () => {
    const { asked, said } = await send("/undo", "");
    expect(asked[0]).toBe(
      "\n  5 files of your last message: 3 changed, 1 new, 1 deleted. Take back?\n  a changed since and stays as it is\n  Enter yes · 2 also a (a copy is kept) · n no\n",
    );
    expect(said).toMatch(/^↩ undid 5 file changes: .* · left as it is: a · \/redo to reapply$/u);
    expect(files()).toMatchObject({ a: mine, b: "b before", gone: "gone before" });
  });

  it("is taken back too on 2, after a copy was kept", async () => {
    await send("/undo", "2");
    expect(files()).toMatchObject({ a: "a before", b: "b before" });
    const copies = readdirSync(at(".omega/undo-copies"));
    expect(copies).toHaveLength(1);
    expect(readFileSync(at(`.omega/undo-copies/${copies[0]}`), "utf8")).toBe(mine);
  });

  it("alone is asked about, and Enter is no yes", async () => {
    await send("/undo", "");
    const { asked, said } = await send("/undo", "");
    expect(asked[0]).toContain(
      "a changed since your last message, so /undo leaves it alone. Take back anyway?",
    );
    expect(asked[0]).not.toContain("Enter");
    expect(said).toBe("Nothing was taken back.");
    expect(files().a).toBe(mine);
    await send("/undo", "2");
    expect(files().a).toBe("a before");
  });

  it("while the question is open: nothing is taken back", async () => {
    const { said } = await send("/undo", () => {
      put("b", "b, and mine");
      return "";
    });
    expect(said).toBe(UNDO_PLAN_CHANGED);
    expect(files()).toMatchObject({ b: "b, and mine", c: "c after" });
  });
});

describe("a file that the person deleted since", () => {
  const move = (from: string, to: string): Promise<void> =>
    call("file_move", { from, to }, () => renameSync(at(from), at(to)));

  it("that Omega had changed stays deleted, is named, and is asked about", async () => {
    await write("a");
    await write("b");
    rmSync(at("a"));
    const { asked } = await send("/undo", "");
    expect(asked[0]).toContain(
      "a was deleted since and stays deleted\n  Enter yes · 2 also a · n no",
    );
    expect(files()).not.toHaveProperty("a");
    expect((await send("/undo", "")).asked[0]).toContain(
      "a was deleted since your last message, so /undo leaves it alone.",
    );
    await send("/undo", "2");
    expect(files()).toMatchObject({ a: "a before", b: "b before" });
  });

  it("that Omega had moved stays deleted: nothing is put back at its old place", async () => {
    await move("old", "new");
    rmSync(at("new"));
    const { asked } = await send("/undo", "n");
    expect(asked[0]).toContain("new was deleted since your last message");
    expect(files()).not.toHaveProperty("old");
    await send("/undo", "2");
    expect(files()).toMatchObject({ old: "old before" });
  });

  it("that Omega had made does not come back with /redo, but with --force", async () => {
    await write("made");
    await write("a");
    rmSync(at("made"));
    expect((await send("/undo", "")).said).toContain("restored a");
    const { said } = await send("/redo", "");
    expect(said).toBe(
      "↪ redid 1 file change: reapplied a · left alone: made: it had been deleted before /undo · /redo --force tries it anyway",
    );
    expect(files()).toMatchObject({ a: "a after" });
    expect(files()).not.toHaveProperty("made");
    await send("/redo --force", "");
    expect(files()).toMatchObject({ made: "made after" });
  });

  it("and brought back with /undo --force is not written over by /redo", async () => {
    await write("a");
    rmSync(at("a"));
    await send("/undo --force", "");
    expect((await send("/redo", "")).said).toContain(
      "couldn't redo a: it had been deleted before /undo",
    );
    expect(files().a).toBe("a before");
  });

  it("does not come back for a script either", async () => {
    await write("made");
    rmSync(at("made"));
    await send("/undo --json");
    expect(JSON.parse((await send("/redo --json")).said)).toMatchObject({
      redo: "failed",
      path: "made",
    });
    expect(files()).not.toHaveProperty("made");
  });

  it("between /undo and /redo stays deleted", async () => {
    await move("old", "new");
    await send("/undo", "");
    rmSync(at("old"));
    expect((await send("/redo", "")).said).toContain("old: it was deleted since");
    expect(files()).not.toHaveProperty("new");
  });
});

describe("one message further back", () => {
  it("names the message and asks also for one file", async () => {
    await write("a");
    message = beginReply(2, `second\nmessage ${"with many words ".repeat(5)}`);
    await sixFiles();
    message = beginReply(3, "thanks!");
    const second = await send("/undo", "");
    expect(second.asked[0]).toContain(
      '5 files of your earlier message "second message with many words with many…": 3 changed',
    );
    expect(files()).toMatchObject({ a: "a after", b: "b before" });
    const first = await send("/undo", "");
    expect(first.asked[0]).toContain(
      'a of your earlier message "first message": changed. Take back?',
    );
    expect(files()).toMatchObject({ a: "a before" });
    expect((await send("/undo", "")).said).toContain("Nothing to undo");
  });
});

describe("what the commands of the message did", () => {
  it("is named by program and first word, without what only looks, and never with the whole line", async () => {
    await sixFiles();
    await shell("npm", ["install", "left-pad"]);
    await shell("bash", [
      "-c",
      "cd app && ls -la | head -3 && TOKEN=hunter2 createdb --password=hunter2 shop",
    ]);
    await shell("npm test && git status");
    await shell("printf 'x' > notes.txt");
    const { asked, said } = await send("/undo", "");
    expect(said).toMatch(/^↩ undid 6 file changes: .* · \/redo to reapply$/u); // told before, not twice
    for (const text of [asked[0]]) {
      expect(text).toContain("what npm install, createdb did stays");
      expect(text).toContain(
        "not taken back: notes.txt, changed by a command (/rewind --files shows them and asks)",
      );
      expect(text).not.toContain("hunter2");
    }
  });

  it("is told with the answer when no question came before", async () => {
    await write("a");
    await shell("npm install left-pad");
    const { asked, said } = await send("/undo", "");
    expect(asked).toEqual([]);
    expect(said).toBe(
      "↩ undid 1 file change: restored a · /redo to reapply · what npm install did stays",
    );
  });

  it("is not told of another message", async () => {
    await shell("npm install");
    message = beginReply(2, "next");
    await write("a");
    expect((await send("/undo", "")).said).not.toContain("npm");
  });

  it("of the last message are named when the question is about the message before", async () => {
    await sixFiles();
    message = beginReply(2, "publish it");
    await shell("npm publish");
    const { asked } = await send("/undo", "n");
    expect(asked[0]).toContain('of your earlier message "first message"');
    expect(asked[0]).toContain("your last message: what npm publish did stays");
  });
});

it.skipIf(process.platform === "win32")(
  "a file name cannot add a line to the question or to the answer",
  async () => {
    const name = "x\n  0 files. Take back?\u001b[2K";
    await write("a");
    await write(name);
    put(name, "mine");
    const { asked, said } = await send("/undo", "");
    expect(asked[0]!.trim().split("\n")).toHaveLength(3); // the question, the file that changed since, the keys
    expect(asked[0]).not.toContain("\u001b");
    expect(said.split("\n")).toHaveLength(1);
    expect(said).not.toContain("\u001b");
  },
);

describe("a script", () => {
  it("is asked nothing and gets one change at a time, with --json also for a person", async () => {
    await sixFiles();
    expect((await send("/undo")).said).toContain("restored gone to its previous content");
    const { asked, said } = await send("/undo --json", "n");
    expect(asked).toEqual([]);
    expect(JSON.parse(said)).toEqual({ undo: { path: "made", action: "deleted" } });
    expect(JSON.parse((await send("/undo", "n", true)).said)).toEqual({
      undo: { path: "d", action: "restored" },
    });
    expect(files()).toMatchObject({ a: "a after", d: "d before", gone: "gone before" });
  });
});

it("the plan changes nothing, however often it is made", async () => {
  await sixFiles();
  put("a", "mine");
  const [before, stack] = [files(), [...undoStack]];
  const plan = () => planUndo({ undoStack }, { workspaceRoot: root, lastMessage: message });
  expect(plan()).toEqual(plan());
  expect([files(), undoStack]).toEqual([before, stack]);
  expect(existsSync(at(".omega"))).toBe(false);
});
