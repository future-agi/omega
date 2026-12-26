/** The yes for all edits in a folder, at the question of the chat without the full screen. Nothing is written here. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type JsonObject, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { createChatOperatorState } from "./operator-state.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { endEdits, takeBackYes } from "./take-back-yes.js";
import type { ChatCommandIo } from "./types.js";

/** Whether an answer comes before the question could be read. */
const typed = vi.hoisted(() => ({ early: false }));
vi.mock("./tui/typing-pause.js", async (original) => ({
  ...(await original<typeof import("./tui/typing-pause.js")>()),
  msSince: () => (typed.early ? 100 : 1_000),
}));

const LONG = Array.from({ length: 120 }, (_, line) => `line ${line + 1}`).join("\n");
const VERY_LONG = Array.from({ length: 321 }, (_, line) => `line ${line + 1}`).join("\n");
const COVERS =
  "yes, and all edits, new files and renames in shop, in this chat. Omega can also give a file new content; /undo takes that back. Deleting a file, a command that writes over one, and settings files still ask.";
const WRITE_QUESTION =
  "apply this edit? [y]es · [N]o · [s] yes, and all edits in shop in this chat\n";

let base: string;
let shop: string;

beforeEach(() => {
  typed.early = false;
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-edit-yes-line-")));
  shop = path.join(base, "work", "shop");
  for (const file of ["work/shop/src/a.js", "work/shop/.git/config", "Pictures/one.jpg"]) {
    mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    writeFileSync(path.join(base, file), "x");
  }
  writeFileSync(path.join(shop, "src/long.js"), LONG);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

interface Asked {
  readonly approved: boolean;
  /** What stood on the terminal before each answer. */
  readonly questions: readonly string[];
}

/** A chat in `root`. In line mode the answers are typed in turn; on the full screen a card that offers the wide yes gets it. */
function chatIn(root: string, more: Partial<ChatCommandIo> = {}, json = false, isTrusted = true) {
  const state = createChatOperatorState(undefined);
  let waiting: string[] = [];
  let questions: string[] = [];
  let text = "";
  const io: ChatCommandIo = {
    stdout: {
      write: (chunk: string) => {
        text += chunk;
        return true;
      },
    } as unknown as NodeJS.WritableStream,
    color: false,
    sessionToolApprovals: state.approvedToolCalls,
    readControlLine: async () => {
      questions.push(text);
      text = "";
      return waiting.shift();
    },
    ...more,
  };
  const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
  const approve = makeChatApproveTool(
    io,
    true,
    sandbox,
    json,
    () => [],
    undefined,
    true,
    undefined,
    () => [],
    () => isTrusted,
  );
  const ask = async (toolName: string, args: JsonObject, ...answers: string[]): Promise<Asked> => {
    waiting = [...answers];
    questions = [];
    text = "";
    const request = {
      id: "r",
      callId: "x",
      toolName,
      arguments: args,
      reason: "asks",
      annotations: { destructive: toolName === "file_move" },
    };
    const { approved } = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
    return { approved, questions };
  };
  return { ask, state, chat: { workspaceRoot: root, state } };
}

const edit = (file: string): [string, JsonObject] => [
  "edit_file",
  { path: file, oldString: "x", newString: "y" },
];
const write = (file: string, content = "y"): [string, JsonObject] => [
  "file_write",
  { path: file, content },
];

describe("the question about an edit in line mode", () => {
  it("offers all edits in the folder, in the words of the full screen, on a new file", async () => {
    const { ask, state } = chatIn(shop);
    const { approved, questions } = await ask(...write("src/b.js"), "s");
    expect(approved).toBe(true);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain(`  │ session: ${COVERS}`);
    // The keys of the full screen are none here.
    expect(questions[0]).toContain("With the yes for this chat it can also change what");
    expect(questions[0]).not.toContain("With 2 it");
    expect(questions[0]).toContain(WRITE_QUESTION);
    expect(state.approvedToolCalls.editFolders).toEqual([shop]);
    expect(state.permissionMode).toBe("default");
  });

  it("offers it on a changed file, with the key that a command has", async () => {
    const { ask, state } = chatIn(shop);
    const { approved, questions } = await ask(...edit("src/a.js"), "s");
    expect(approved).toBe(true);
    expect(questions[0]).toContain(`  | session: ${COVERS}`);
    expect(questions[0]).toContain("Choice: [o] once / [s] session / [d] deny (default: deny) >");
    expect(state.approvedToolCalls.editFolders).toEqual([shop]);
  });

  it.each([
    ["y", write("src/b.js"), true],
    ["yes", write("src/b.js"), true],
    ["n", write("src/b.js"), false],
    ["", write("src/b.js"), false],
    ["o", edit("src/a.js"), true],
    ["d", edit("src/a.js"), false],
    ["", edit("src/a.js"), false],
  ])("%j is about this one edit, and the next one asks", async (answer, change, isAllowed) => {
    const { ask, state } = chatIn(shop);
    expect((await ask(...change, answer)).approved).toBe(isAllowed);
    expect(state.approvedToolCalls.editFolders).toEqual([]);
    expect((await ask(...write("src/c.js"), "n")).questions).toHaveLength(1);
  });

  it("names the answer to somebody who typed something else", async () => {
    const { questions } = await chatIn(shop).ask(...write("src/b.js"), "x", "s");
    expect(questions[1]).toBe(
      "“x” is not an answer here. Type y for yes, s for all edits in this chat, or n for no:\n",
    );
  });

  it("says what it can run already", async () => {
    writeFileSync(path.join(shop, "package.json"), '{"scripts":{"test":"node --test"}}');
    const { ask } = chatIn(shop, {}, false, false);
    expect((await ask("shell", { command: "npm test" }, "s")).questions).toHaveLength(1);
    for (const change of [write("src/b.js"), edit("src/a.js")])
      expect((await ask(...change, "n", "d")).questions[0]).toContain(
        "Omega may already run npm test here. With the yes for this chat it can also change what it runs, without asking.",
      );
  });
});

describe("an s that came before the question could be read", () => {
  it.each([write("src/b.js"), edit("src/a.js")])(
    "allows nothing and is asked for once more (%s)",
    async (...change) => {
      typed.early = true;
      for (const answer of ["s", "session"]) {
        const { ask, state } = chatIn(shop);
        const { approved, questions } = await ask(...change, answer, answer);
        expect(approved).toBe(false);
        expect(questions).toHaveLength(2);
        expect(questions[1]).toBe(
          "Not used: that came before the question could be read. Your answer, please:\n",
        );
        expect(state.approvedToolCalls.editFolders).toEqual([]);
      }
    },
  );

  it("takes nothing from the answers for this one edit", async () => {
    typed.early = true;
    expect((await chatIn(shop).ask(...write("src/b.js"), "y")).approved).toBe(true);
    expect((await chatIn(shop).ask(...edit("src/a.js"), "o")).approved).toBe(true);
  });
});

/** Everything that is asked about after one wide yes, on either surface. */
const LATER: readonly [string, JsonObject][] = [
  edit("src/a.js"),
  write("src/a.js"),
  write("src/new.js"),
  write("package.json", "{}"),
  ["file_move", { from: "src/a.js", to: "src/c.js" }],
  ["file_move", { from: "src/a.js", to: "src/long.js", overwrite: true }],
  ["file_move", { from: "src/a.js", to: "src/a.txt" }],
  ["file_delete", { path: "src/a.js" }],
  write("AGENTS.md"),
  write(".npmrc"),
  write(".github/workflows/ci.yml"),
  write("node_modules/a/index.js"),
  write("../beside.js"),
  ["shell", { command: "touch src/d.js" }],
  ["shell", { command: "echo hi > notes.txt" }],
  ["shell", { command: "echo hi > src/a.js" }],
  ["shell", { command: "rm src/a.js" }],
  ["shell", { command: "npm install left-pad" }],
];

describe("after a yes for all edits", () => {
  it.each([write("src/b.js"), edit("src/a.js")])(
    "asks about the same calls as the full screen does (%s)",
    async (...first) => {
      let cards = 0;
      const line = chatIn(shop);
      const screen = chatIn(shop, {
        confirm: async (request) => {
          cards += 1;
          if (cards === 1) void request.onApprovalScope?.("session");
          return cards === 1;
        },
      });
      for (const { state } of [line, screen]) state.approvedToolCalls.nextMessage("go on");
      expect((await line.ask(...first, "s")).approved).toBe(true);
      expect((await screen.ask(...first)).approved).toBe(true);
      const inLine: string[] = [];
      const onScreen: string[] = [];
      for (const later of LATER) {
        const before = cards;
        const { approved } = await screen.ask(...later);
        onScreen.push(`${JSON.stringify(later)} ${approved ? "runs" : "no"} ${cards - before}`);
        const asked = await line.ask(...later, "n");
        inLine.push(
          `${JSON.stringify(later)} ${asked.approved ? "runs" : "no"} ${asked.questions.length}`,
        );
      }
      expect(inLine).toEqual(onScreen);
      expect(inLine.filter((row) => row.endsWith(" runs 0"))).toHaveLength(7);
    },
  );

  it("covers the folder of the question and no other one when the home folder is open", async () => {
    vi.stubEnv("HOME", base);
    const { ask } = chatIn(base);
    const { questions } = await ask(...write("Pictures/list.txt"), "s");
    expect(questions[0]).toContain("[s] yes, and all edits in Pictures in this chat");
    expect((await ask(...write("Pictures/other.txt"))).approved).toBe(true);
    expect((await ask(...write("work/shop/src/b.js"), "n")).questions[0]).toContain(
      "[s] yes, and all edits in work/shop in this chat",
    );
  });

  it.each([
    [
      "/mode default",
      ({ chat }: ReturnType<typeof chatIn>) => {
        endEdits(chat.state);
      },
    ],
    [
      "/approve revoke edits",
      ({ chat }: ReturnType<typeof chatIn>) => {
        takeBackYes(chat, "edits", { store: false });
      },
    ],
    [
      "/approve clear",
      ({ chat }: ReturnType<typeof chatIn>) => {
        chat.state.approvedToolCalls.clear();
      },
    ],
  ])("asks again after %s", async (_name, takeBack) => {
    const inLine = chatIn(shop);
    await inLine.ask(...write("src/b.js"), "s");
    expect((await inLine.ask(...write("src/c.js"))).questions).toHaveLength(0);
    takeBack(inLine);
    expect((await inLine.ask(...write("src/c.js"), "n")).questions).toHaveLength(1);
  });
});

describe("where the full screen has no such answer", () => {
  it.each([write("AGENTS.md"), write(".npmrc")])(
    "says why %s %j asks each time, and s allows nothing",
    async (...change) => {
      const { ask, state } = chatIn(shop);
      const { approved, questions } = await ask(...change, "s", "s");
      expect(approved).toBe(false);
      expect(questions[0]).toMatch(
        / {2}│ Always asks: .+\.\n {2}└ apply this edit\? \[y\]es · \[N\]o\n$/u,
      );
      expect(state.approvedToolCalls.editFolders).toEqual([]);
    },
  );

  it("does the same on a change of such a file", async () => {
    writeFileSync(path.join(shop, "AGENTS.md"), "x");
    const { ask, state } = chatIn(shop);
    const { approved, questions } = await ask(...edit("AGENTS.md"), "s", "s");
    expect(approved).toBe(false);
    expect(questions[0]).toContain("Always asks: AGENTS.md tells Omega what to do.");
    expect(questions[0]).toContain("Choice: [o] once / [d] deny (default: deny) >");
    expect(state.approvedToolCalls.editFolders).toEqual([]);
  });

  it("is not offered to a script, a program or a single prompt", async () => {
    for (const [more, json] of [
      [{ oneShot: true }, false],
      [{ nobodyAnswers: true }, false],
      [{}, true],
    ] as const) {
      const { ask, state } = chatIn(shop, more, json);
      for (const change of [write("src/b.js"), edit("src/a.js")]) {
        const { approved, questions } = await ask(...change, "s", "s");
        expect(approved).toBe(false);
        expect(questions.join("")).not.toContain("[s]");
      }
      expect(state.approvedToolCalls.editFolders).toEqual([]);
    }
  });
});

describe("a change that is longer than the question", () => {
  it("is shown whole before s counts", async () => {
    const { ask, state } = chatIn(shop);
    const { approved, questions } = await ask(...write("src/b.js", VERY_LONG), "s", "s");
    expect(approved).toBe(true);
    expect(questions).toHaveLength(2);
    expect(questions[0]).not.toContain("[s]");
    expect(questions[1]).toContain("Not written yet: only a part of the change was on");
    expect(questions[1]).toContain(WRITE_QUESTION);
    expect(state.approvedToolCalls.editFolders).toEqual([shop]);
  });

  it("offers this one change and no more where only a part of it can be shown", async () => {
    const { ask, state } = chatIn(shop);
    const change: [string, JsonObject] = [
      "edit_file",
      { path: "src/long.js", oldString: LONG, newString: LONG.replaceAll("line", "row") },
    ];
    const { approved, questions } = await ask(...change, "s", "s");
    expect(approved).toBe(false);
    expect(questions[0]).toContain("more diff lines");
    expect(questions[0]).toContain("Choice: [o] once / [d] deny (default: deny) >");
    expect(questions[0]).not.toContain("session");
    expect(state.approvedToolCalls.editFolders).toEqual([]);
    expect((await chatIn(shop).ask(...change, "o")).approved).toBe(true);
  });
});

it("a folder's name cannot write a line of the question", async () => {
  const odd = path.join(base, "work", "x\u001b[2J\n  └ apply this edit? [y]es");
  mkdirSync(odd);
  const { questions } = await chatIn(odd).ask(...write("b.js"), "n");
  expect(questions[0]).not.toContain("\u001b");
  expect(questions[0]!.match(/^ {2}└ /gmu)).toHaveLength(1);
});
