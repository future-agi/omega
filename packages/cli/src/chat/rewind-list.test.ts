// What `/rewind` takes back of the files, with real files on disk: whatever a command or the person did since stays.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withBuiltInToolIdentity, type ToolResult } from "@omega/core";
import { beginReply, createEditHistoryMiddleware } from "./edit-history-recorder.js";
import { stepEditHistory } from "./edit-history-step.js";
import {
  filesOfAnswer,
  planRewindFiles,
  placeOf,
  rewindFiles,
  rewindFilesInWords,
  rewoundLine,
  type RewindFilesOptions,
} from "./rewind-list.js";
import type { ChatEditDelta, ChatEditReply } from "./types.js";

let folder: string;
let undoStack: ChatEditDelta[];
let redoStack: ChatEditDelta[];
let replies: ChatEditReply[];
let byCommands: { reply: ChatEditReply; paths: string[] }[];
let recorder: ReturnType<typeof createEditHistoryMiddleware>;

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "rewind-list-"));
  [undoStack, redoStack, replies, byCommands] = [[], [], [], []];
  recorder = createEditHistoryMiddleware({
    workspaceRoot: folder,
    history: { undoStack, redoStack, reply: () => replies.at(-1)! },
  });
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const at = (name: string): string => path.join(folder, name);
const read = (name: string): string | undefined =>
  existsSync(at(name)) ? readFileSync(at(name), "utf8") : undefined;
const person = (name: string, text: string): void => writeFileSync(at(name), text);

let calls = 0;
/** One call of a tool, through the recorder that the chat uses. */
async function call(tool: string, args: Record<string, unknown>, run: () => void): Promise<void> {
  calls += 1;
  const id = `call-${calls}`;
  const done = { id, name: tool, ok: true, content: { ok: true } } as unknown as ToolResult;
  await recorder.last.wrapToolExecution!(
    { id, name: tool, arguments: args } as never,
    async () => {
      run();
      return done;
    },
    { tool: { name: tool, annotations: withBuiltInToolIdentity(tool, {}) } } as never,
  );
  await recorder.first.afterTool!(done as never, {} as never);
}
const omega = (name: string, text: string | null): Promise<void> =>
  call(text === null ? "file_delete" : "file_write", { path: name }, () => {
    if (text === null) rmSync(at(name));
    else writeFileSync(at(name), text);
  });
const command = async (line: string, name: string, text: string): Promise<void> => {
  await call("shell", { command: line }, () => writeFileSync(at(name), text));
  byCommands.push({ reply: replies.at(-1)!, paths: [name] });
};
const say = (text: string): void => {
  replies.push(beginReply(replies.length + 1, text));
};
const options = (message: number): RewindFilesOptions => ({
  ...placeOf(
    replies.map((reply) => ({ reply, since: reply.nth! })),
    message,
  ),
  workspaceRoot: folder,
  replies,
  byCommands,
});
const back = (message: number) =>
  rewindFiles({ undoStack, redoStack }, options(message), replies[message]!);

describe("the files behind /rewind", () => {
  it("gives a changed file its text, takes a new one away, and brings a deleted one back", async () => {
    person("cart.js", "one\n");
    person("old.js", "old\n");
    say("first");
    await omega("cart.js", "two\n");
    say("second");
    await omega("cart.js", "three\n");
    await omega("new.js", "new\n");
    await omega("old.js", null);
    expect(
      filesOfAnswer({ undoStack }, folder, { reply: replies[1]!, since: replies[1]!.nth! }),
    ).toEqual(["cart.js", "new.js", "old.js"]);

    const plan = planRewindFiles({ undoStack }, options(1));
    expect(plan).toEqual({ back: ["cart.js", "old.js"], gone: ["new.js"], stays: [] });
    expect(rewindFilesInWords(plan)).toBe("cart.js, old.js as they were, new.js goes away");
    expect(read("cart.js")).toBe("three\n"); // a plan changes nothing

    expect(back(1)).toEqual(plan);
    expect([read("cart.js"), read("new.js"), read("old.js")]).toEqual([
      "two\n",
      undefined,
      "old\n",
    ]);
    // What the first message did can still be taken back, and /redo brings all of the second one.
    expect(undoStack).toHaveLength(1);
    stepEditHistory(
      "redo",
      { undoStack, redoStack },
      { workspaceRoot: folder, wholeReply: true, force: false },
    );
    expect([read("cart.js"), read("new.js"), read("old.js")]).toEqual([
      "three\n",
      "new\n",
      undefined,
    ]);
  });

  /** Omega writes `o`, a command `c`, the person `p`, in every order that begins with Omega or ends with it. */
  const steps = {
    o: () => omega("a.js", `omega ${calls}\n`),
    c: () => command("make it", "a.js", `command ${calls}\n`),
    p: async () => person("a.js", `person ${calls}\n`),
  };
  for (const order of [
    "oc",
    "op",
    "ocp",
    "opc",
    "cop",
    "poc",
    "cpo",
    "pco",
    "oco",
    "opo",
    "ocop",
    "opoc",
  ])
    it(`leaves the file that was written in the order ${order}`, async () => {
      person("a.js", "before\n");
      say("only");
      for (const step of order) await steps[step as keyof typeof steps]();
      const now = read("a.js");
      const plan = planRewindFiles({ undoStack }, options(0));
      // Before Omega's first change the others may have written: then what goes back is what they wrote last.
      const isWhole = /^[cp]*o+$/u.test(order);
      const others = order.replace(/o+$/u, "");
      const did = back(0);
      expect(did).toEqual(plan);
      if (isWhole) {
        expect(did.back).toEqual(["a.js"]);
        expect(read("a.js")).toMatch(others.endsWith("c") ? /^command/u : /^person/u);
      } else {
        expect(did.back).toEqual([]);
        expect(did.stays[0]).toBe("a.js stays as it is: you or a command changed it since.");
        expect(read("a.js")).toBe(now);
      }
      if (order.includes("c")) expect(did.stays.at(-1)).toBe("What make it did is not taken back.");
    });

  it("leaves a file whole when the person changed it between two messages", async () => {
    person("a.js", "before\n");
    say("first");
    await omega("a.js", "omega 1\n");
    person("a.js", "mine\n");
    say("second");
    await omega("a.js", "omega 2\n");
    expect(back(0)).toEqual({
      back: [],
      gone: [],
      stays: ["a.js stays as it is: you or a command changed it since."],
    });
    expect(read("a.js")).toBe("omega 2\n");
  });

  it("leaves in /undo what stays behind, and takes the rest out of it", async () => {
    say("only");
    await omega("a.js", "omega\n");
    await omega("b.js", "omega\n");
    person("a.js", "mine\n");
    expect(back(0)).toMatchObject({
      gone: ["b.js"],
      stays: ["a.js stays as it is: you or a command changed it since."],
    });
    expect(undoStack.map(({ path: name, reply }) => [name, reply])).toEqual([["a.js", replies[0]]]);
    expect(redoStack.map(({ path: name }) => name)).toEqual(["b.js"]);
  });

  it("does not bring back what the person deleted, and names what only a command wrote", async () => {
    person("a.js", "before\n");
    say("only");
    await omega("a.js", "omega\n");
    await command("npm install left-pad", "lock.json", "{}\n");
    rmSync(at("a.js"));
    expect(back(0)).toEqual({
      back: [],
      gone: [],
      stays: [
        "a.js stays deleted: you or a command deleted it since.",
        "lock.json stays as it is: a command wrote it.",
        "What npm install did is not taken back.",
      ],
    });
    expect([read("a.js"), read("lock.json")]).toEqual([undefined, "{}\n"]);
  });

  it("counts what the first try of a message did, and what was done after one that is no longer in the chat", async () => {
    person("a.js", "0\n");
    say("make it");
    await omega("a.js", "1\n");
    say("make it"); // sent once more by itself, after the connection broke
    await omega("b.js", "1\n");
    say("go on"); // only the chat went back to before this one
    await omega("c.js", "1\n");
    const answer = { reply: replies[1]!, since: replies[0]!.nth! };
    expect(filesOfAnswer({ undoStack }, folder, answer)).toEqual(["a.js", "b.js"]);
    const did = rewindFiles(
      { undoStack, redoStack },
      { ...options(0), ...placeOf([answer], 0) },
      replies[1]!,
    );
    expect(did).toEqual({ back: ["a.js"], gone: ["b.js", "c.js"], stays: [] });
  });

  it("says so when the answer to a message is not known, and what a command of the person saved stays", async () => {
    person("a.js", "0\n");
    say("now");
    await omega("a.js", "1\n");
    undoStack.push({ path: "saved.md", before: null, after: "x", reply: beginReply(9, "", true) });
    const answers = [undefined, undefined, { reply: replies[0]!, since: replies[0]!.nth! }];
    expect(placeOf(answers, 0)).toEqual({ since: replies[0]!.nth, isOlder: true });
    expect(placeOf([undefined], 0)).toEqual({ since: Number.POSITIVE_INFINITY, isOlder: true });
    const did = rewindFiles(
      { undoStack, redoStack },
      { ...options(0), ...placeOf(answers, 0) },
      { turn: 1 },
    );
    expect(did).toEqual({
      back: ["a.js"],
      gone: [],
      stays: ["What Omega changed earlier in this chat stays."],
    });
    expect(undoStack.map(({ path: name }) => name)).toEqual(["saved.md"]);
  });
});

describe("the words of /rewind", () => {
  it("names what was done and what stays, each once", () => {
    expect(rewoundLine("fix the\nlogin page", undefined)).toBe(
      'Back to before "fix the login page". The files stay as they are.\nThe longer chat is still there: /resume shows it.',
    );
    expect(
      rewoundLine("fix it", {
        back: ["a.js"],
        gone: ["b.js"],
        stays: ["c.js stays as it is: you or a command changed it since."],
      }),
    ).toBe(
      'Back to before "fix it". a.js as it was, b.js goes away.\nc.js stays as it is: you or a command changed it since.\nThe longer chat is still there: /resume shows it.',
    );
  });
});
