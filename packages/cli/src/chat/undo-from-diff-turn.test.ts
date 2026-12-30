/** /undo and /redo in the full-screen chat: real turns, real file tools, in the default mode and with full access. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trustFolderAsItIs } from "./trusted-folder.test-helper.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiApprovalRequest, TuiEventHandlers } from "./tui/types.js";
import type { UndoPlan } from "./undo-plan.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

type Call = readonly [tool: string, input: JsonObject];
/** Answers `turn N` with the calls of turn N, one at a time. With `sameId` every call of the chat has the same id. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private readonly asked: number[] = [];
  constructor(
    private readonly turns: readonly (readonly Call[])[],
    private readonly sameId = false,
  ) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (/skeptic|verifier|monitor|critic/u.test(request.agent.id)) {
      return {
        content:
          'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
      };
    }
    const all = JSON.stringify(request.messages);
    const turn = this.turns
      .map((_calls, index) => all.includes(`turn ${index + 1}:`))
      .lastIndexOf(true);
    const next = (this.turns[turn] ?? []).findIndex((_call, index) =>
      this.sameId ? index >= (this.asked[turn] ?? 0) : !all.includes(`call-${turn}-${index}`),
    );
    if (all.includes("continuation]") || next < 0) return { content: "FINAL ANSWER: done" };
    const [tool, input] = this.turns[turn]![next]!;
    this.asked[turn] = next + 1;
    return {
      content: "",
      toolCalls: [
        {
          id: this.sameId ? "call" : `call-${turn}-${next}`,
          name: tool as ToolCall["name"],
          arguments: input,
        },
      ],
    };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const FULL_ACCESS = ["--dangerously-allow-all-tools"];
async function chat(
  files: Record<string, string | Buffer | { readonly linkTo: string }>,
  turns: readonly (readonly Call[])[],
  flags: readonly string[],
  sameId = false,
  answer: "once" | "session" = "once",
) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-undo-diff-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-undo-diff-ws-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    for (const directory of [home, workspace]) rmSync(directory, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true });
    if (typeof content === "object" && "linkTo" in content)
      symlinkSync(path.join(workspace, content.linkTo), path.join(workspace, name));
    else writeFileSync(path.join(workspace, name), content);
  }
  execFileSync("git", ["init", "--quiet", workspace]);
  trustFolderAsItIs({ workspaceRoot: workspace });
  const messages: string[] = [];
  const cards: TuiApprovalRequest[] = [];
  let settled = 0;
  const controller = createLiveTuiController({
    io: {
      provider: new ScriptedProvider(turns, sameId),
      memory: new InMemoryMemoryStore(),
      workspace,
      env: process.env,
    },
    args: [
      "--model",
      "fixture",
      "--session",
      "undo-diff",
      "--max-retries",
      "0",
      "--no-society-auto",
      ...flags,
    ],
    workspaceRoot: workspace,
  });
  cleanup.push(() => controller.stop());
  const nothing = (): void => {};
  const handlers: TuiEventHandlers = {
    onMessage: (message) => void messages.push(message.text),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: (status) => {
      if ((status as { settledTurn?: boolean }).settledTurn === true) settled += 1;
    },
    onApproval: (request) => {
      cards.push(request);
      void controller.resolveApproval(request.id, answer);
    },
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  for (let turn = 1; turn <= turns.length; turn += 1) {
    controller.submit(`turn ${turn}: change the files`);
    await vi.waitFor(() => expect(settled).toBeGreaterThanOrEqual(turn), { timeout: 40_000 });
  }
  const say = (run: () => void): string => {
    const from = messages.length;
    run();
    return messages.slice(from).join("\n");
  };
  return {
    cards,
    plan: () => controller.undoPlan!(),
    undo: (force?: boolean, plan?: UndoPlan) => say(() => controller.undoEdits!(force, plan)),
    redo: (force?: boolean) => say(() => controller.redoEdits!(force)),
    read: (name: string) => readFileSync(path.join(workspace, name)),
    at: (name: string) => path.join(workspace, name),
    put: (name: string, content: string) => writeFileSync(path.join(workspace, name), content),
  };
}
const write = (file: string, content: string): Call => ["file_write", { path: file, content }];
const LATIN1 = Buffer.from("caf\u00e9\nfoo\n", "latin1");

describe.each([
  ["in the default mode", []],
  ["with full access", FULL_ACCESS],
])("/undo of a turn, %s", (_mode, flags) => {
  it("takes back what every file tool did, byte for byte, and /redo brings all of it again in one step", async () => {
    const text = Buffer.from("\ufeffone\r\ntwo\r\n");
    const before: Record<string, Buffer> = {
      ".gitignore": Buffer.from("*.log\n"),
      "edited.txt": text,
      "ignored.log": Buffer.from([0, 255, 13, 10]),
      "latin1.txt": LATIN1,
      "moved.txt": Buffer.from("moved\n"),
      // Binary and over 1 MiB: the card does not show it, and /undo still brings it back.
      "over.txt": Buffer.concat([Buffer.from([0, 255]), Buffer.alloc(1_500_000, 7)]),
    };
    const { undo, redo, read, at, cards } = await chat(
      before,
      [
        [
          write("latin1.txt", "new\n"),
          write("made.txt", "made\n"),
          ["edit_file", { path: "edited.txt", oldString: "two", newString: "three" }],
          ["file_delete", { path: "ignored.log" }],
          ["file_move", { from: "moved.txt", to: "over.txt", overwrite: true }],
        ],
      ],
      flags,
    );
    const now = (): Record<string, Buffer> =>
      Object.fromEntries(
        [...Object.keys(before), "made.txt"]
          .filter((name) => existsSync(at(name)))
          .map((name) => [name, read(name)]),
      );
    const after = now();
    expect(Object.keys(after).sort()).toEqual([
      ".gitignore",
      "edited.txt",
      "latin1.txt",
      "made.txt",
      "over.txt",
    ]);
    expect(undo()).toMatch(
      /^. undid 6 file changes: restored \S+, \S+; removed made\.txt and 3 more · \/redo to reapply$/u,
    );
    expect(now()).toEqual(before);
    expect(redo()).toMatch(
      /^. redid 6 file changes: reapplied \S+, \S+; removed (moved\.txt|ignored\.log) and 3 more$/u,
    );
    expect(now()).toEqual(after);
    // The card of the delete promised what happened.
    const card = cards.find((one) => one.command.startsWith("delete "));
    expect(card?.detail).toBe(
      flags.length > 0 ? undefined : "/undo can bring this file back while this chat is open",
    );
    const move = cards.find((one) => one.command.startsWith("move "));
    if (flags.length === 0) expect(move?.detail).toContain("/undo restores the source and over.txt.");
  }, 120_000);

  it("leaves alone, and names, a file somebody changed since; the others go back", async () => {
    const { undo, redo, read, put } = await chat(
      { "a.txt": LATIN1, "b.txt": "one\ntwo\n" },
      [
        [
          write("a.txt", "new\n"),
          ["edit_file", { path: "b.txt", oldString: "two", newString: "three" }],
          write("b.txt", "one\nthree\nfour\n"),
        ],
      ],
      flags,
    );
    put("b.txt", "one\nthree\nfour\nmine\n");
    expect(undo()).toMatch(
      /undid 1 file change: restored a\.txt · left alone: b\.txt: the file is not as Omega left it/u,
    );
    expect(read("a.txt").equals(LATIN1)).toBe(true);
    expect(read("b.txt").toString()).toBe("one\nthree\nfour\nmine\n");
    put("b.txt", "one\nthree\nfour\n");
    expect(undo()).toContain("undid 1 file change: restored b.txt");
    expect(read("b.txt").toString()).toBe("one\ntwo\n");
    put("b.txt", "mine\n");
    expect(redo()).toMatch(/redid 1 file change: reapplied a\.txt · left alone: b\.txt/u);
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["new\n", "mine\n"]);
    put("b.txt", "one\ntwo\n");
    expect(redo()).toContain("redid 1 file change: reapplied b.txt");
    expect(undo()).toContain("undid 2 file changes");
    expect(read("a.txt").equals(LATIN1)).toBe(true);
    expect(read("b.txt").toString()).toBe("one\ntwo\n");
  }, 120_000);

  it("with --force puts the old text back and keeps a copy of what was there", async () => {
    const { undo, redo, read, put } = await chat(
      { "b.txt": "one\ntwo\n" },
      [[["edit_file", { path: "b.txt", oldString: "two", newString: "three" }]]],
      flags,
    );
    put("b.txt", "one\nthree\nmine\n");
    expect(undo()).toMatch(/^couldn't undo b\.txt: .*Nothing was changed\. \/undo --force/u);
    const copy = /\.omega\/undo-copies\/\S+-b\.txt/u.exec(undo(true))![0];
    expect(read(copy).toString()).toBe("one\nthree\nmine\n");
    expect(read("b.txt").toString()).toBe("one\ntwo\n");
    put("b.txt", "other\n");
    expect(redo()).toMatch(/^couldn't redo b\.txt: .*\/redo --force/u);
    expect(redo(true)).toMatch(/redid 1 file change: .*undo-copies/u);
    expect(read("b.txt").toString()).toBe("one\nthree\n");
  }, 120_000);
});

describe("one file outside the open folder", () => {
  const folderOutside = (): { readonly list: string; readonly made: string } => {
    const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-undo-outside-")));
    cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(path.join(folder, "list.txt"), "milk\n");
    return { list: path.join(folder, "list.txt"), made: path.join(folder, "made.txt") };
  };
  const text = (file: string): string => readFileSync(file, "utf8");

  it("is changed after a yes to it, asks once with an answer for the chat, and /undo takes all of it back", async () => {
    const { list, made } = folderOutside();
    const { cards, undo, redo } = await chat(
      {},
      [
        [
          ["edit_file", { path: list, oldString: "milk", newString: "oat milk" }],
          ["file_write", { path: list, content: "eggs\n", mode: "append" }],
        ],
        [write(made, "new\n")],
      ],
      [],
      false,
      "session",
    );
    expect(text(list)).toBe("oat milk\neggs\n");
    expect(text(made)).toBe("new\n");
    expect(cards.map(({ command }) => command)).toEqual(["edit list.txt", "write made.txt"]);
    expect(cards.map(({ standing }) => standing?.length)).toEqual([1, 1]);
    expect(cards[0]!.standing![0]).toMatch(/^outside the open folder omega-undo-diff-ws-\w+: \/.*list\.txt$/u);
    expect(cards[0]!.standing![0]!.endsWith(`: ${list}`)).toBe(true);
    expect(cards[0]!.workspaceContained).toBe(false);
    expect(undo()).toContain("undid 1 file change");
    expect(existsSync(made)).toBe(false);
    expect(undo()).toContain("undid 1 file change");
    expect(text(list)).toBe("milk\n");
    redo();
    expect(text(list)).toBe("oat milk\neggs\n");
  }, 120_000);

  it("is left alone under full access, which asks nobody", async () => {
    const { list, made } = folderOutside();
    const { cards } = await chat(
      {},
      [[write(made, "new\n"), ["edit_file", { path: list, oldString: "milk", newString: "x" }]]],
      FULL_ACCESS,
    );
    expect(cards).toEqual([]);
    expect([existsSync(made), text(list)]).toEqual([false, "milk\n"]);
  }, 120_000);
});

describe("/undo and /redo of turns", () => {
  it("finishes each /undo and /redo before the next one, when they are sent without a pause", async () => {
    const { undo, redo, read } = await chat(
      { "a.txt": "one\n" },
      [[write("a.txt", "two\n")], [write("a.txt", "three\n")]],
      FULL_ACCESS,
    );
    // Nothing is awaited in between: a script or a pasted pair of lines sends them like this.
    const said = [undo(), undo(), redo(), redo(), undo(), redo()];
    expect(said.map((text) => /^. (undid|redid) 1 file change\b/u.exec(text)?.[1])).toEqual([
      "undid",
      "undid",
      "redid",
      "redid",
      "undid",
      "redid",
    ]);
    expect(read("a.txt").toString()).toBe("three\n");
  }, 120_000);
});

describe("the question before /undo", () => {
  it("is about whole messages, newest first, and names the older one", async () => {
    const { plan, undo, redo, put, read, at } = await chat(
      { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" },
      [
        [write("a.txt", "one\n"), write("made.txt", "one\n")],
        [write("b.txt", "two\n"), ["file_delete", { path: "c.txt" }], ["shell", { command: "mkdir d && cp a.txt d/a.txt" }]],
      ],
      FULL_ACCESS,
    );
    const second = plan()!;
    expect(second).toEqual({
      question: "Take back 2 files of your last message: 1 changed, 1 deleted?",
      notes: ["c.txt, b.txt", "what cp did stays"],
      asks: true,
      takes: true,
      anyway: undefined,
      files: [
        expect.objectContaining({ path: "c.txt", kind: "deleted", added: 0, removed: 1 }),
        expect.objectContaining({ path: "b.txt", kind: "changed", added: 1, removed: 1 }),
      ],
    });
    put("b.txt", "mine\n");
    expect(undo(false, second)).toContain("nothing was taken back. Send /undo again");
    expect(existsSync(at("c.txt"))).toBe(false);
    const now = plan()!;
    expect(now).toMatchObject({ question: "Bring back c.txt, which your last message deleted?", anyway: "also b.txt (a copy is kept)" });
    expect(undo(true, now)).toContain("undid 2 file changes");
    expect(read("b.txt").toString()).toBe("b\n");
    expect(plan()).toMatchObject({
      question: 'Take back 2 files of your earlier message "turn 1: change the files": 1 changed, 1 new?',
      asks: true,
    });
    undo(false, plan());
    expect(read("a.txt").toString()).toBe("a\n");
    expect(plan()).toBeUndefined();
    redo();
    expect(read("a.txt").toString()).toBe("one\n");
  }, 90_000);

  it("names a newer message whose command it passes over, once, and is marked on no then", async () => {
    const { plan, undo, read, at } = await chat(
      { "letter.txt": "dear\n" },
      [
        [write("first.txt", "1\n")],
        [write("second.txt", "2\n")],
        [["shell", { command: "mv letter.txt roof.txt" }]],
        [],
      ],
      FULL_ACCESS,
    );
    const asked = plan()!;
    expect(asked).toMatchObject({ asks: true, takes: true, passesOver: true });
    expect(asked.question).toBe('Remove second.txt, which your earlier message "turn 2: change the files" made?');
    expect(asked.notes).toEqual(['your message "turn 3: change the files": what mv did stays']);
    // A no tells nothing off.
    expect(plan()).toEqual(asked);
    expect(undo(false, asked)).toContain("undid 1 file change");
    expect([existsSync(at("second.txt")), read("roof.txt").toString()]).toEqual([false, "dear\n"]);
    const next = plan()!;
    expect(next.question).toContain("Remove first.txt, which your earlier message");
    expect([next.notes, next.passesOver]).toEqual([[], undefined]);
  }, 120_000);

  it("names it again after /redo", async () => {
    const { plan, undo, redo } = await chat(
      { "letter.txt": "dear\n" },
      [[write("first.txt", "1\n")], [["shell", { command: "mv letter.txt roof.txt" }]]],
      FULL_ACCESS,
    );
    const asked = plan()!;
    expect(asked).toMatchObject({ passesOver: true, notes: ["your last message: what mv did stays"] });
    expect(undo(false, asked)).toContain("undid 1 file change");
    expect(redo()).toContain("first.txt");
    expect(plan()).toEqual(asked);
  }, 120_000);

  it("names it until an /undo took something back", async () => {
    const { plan, undo, put } = await chat(
      { "letter.txt": "dear\n" },
      [[write("first.txt", "1\n")], [["shell", { command: "mv letter.txt roof.txt" }]]],
      FULL_ACCESS,
    );
    put("first.txt", "mine\n");
    expect(undo()).toContain("couldn't undo first.txt");
    expect(plan()!.notes).toContain("your last message: what mv did stays");
    expect(undo(true)).toContain("undid 1 file change");
    expect(plan()).toBeUndefined();
  }, 120_000);

  it("says it in the receipt when --force leaves the question out", async () => {
    const { undo } = await chat(
      { "letter.txt": "dear\n" },
      [[write("first.txt", "1\n")], [["shell", { command: "mv letter.txt roof.txt" }]]],
      FULL_ACCESS,
    );
    expect(undo(true)).toContain("your last message: what mv did stays");
  }, 120_000);

  it("names the message that changed files with a command when it is not the last one", async () => {
    const { undo, plan } = await chat(
      { "a.txt": "a\n" },
      [[write("first.txt", "1\n")], [["shell", { command: "echo b >> a.txt" }]], []],
      FULL_ACCESS,
    );
    expect(plan()).toBeUndefined();
    expect(undo()).toContain('Nothing was taken back: your message "turn 2: change the files" changed a.txt with a command');
    expect(plan()).toMatchObject({ notes: [] });
  }, 120_000);

  it("is not asked for one file of the last message", async () => {
    const { plan, undo, at } = await chat({}, [[write("made.txt", "one\n")]], FULL_ACCESS);
    expect(plan()).toMatchObject({ asks: false, question: "Remove made.txt, which your last message made?" });
    expect(undo()).toBe("↩ undid 1 file change: removed made.txt · /redo to reapply");
    expect(existsSync(at("made.txt"))).toBe(false);
  }, 60_000);
});

describe("/undo when the file of the last turn is already as before it", () => {
  it.each([
    ["the user deleted the file it made", "new.txt", undefined],
    ["the user put the old text back", "b.txt", "b\n"],
  ])(
    "says so and leaves the turn before alone when %s",
    async (_name, file, back) => {
      const { undo, redo, read, at, put } = await chat(
        { "a.txt": "old\n", "b.txt": "b\n" },
        [[write("a.txt", "new\n")], [write(file, "text\n")]],
        FULL_ACCESS,
      );
      if (back === undefined) rmSync(at(file));
      else put(file, back);
      expect(undo()).toMatch(
        /^nothing to undo in the last message: \S+ is already as before it\. Nothing was changed\. Run \/undo again/u,
      );
      expect(read("a.txt").toString()).toBe("new\n");
      expect(undo()).toContain("undid 1 file change");
      expect(read("a.txt").toString()).toBe("old\n");
      redo();
      expect(read("a.txt").toString()).toBe("new\n");
    },
    120_000,
  );

  it("passes over turns that were undone from the held bytes, and does not get stuck on them", async () => {
    const { undo, redo, read } = await chat(
      { "a.txt": "a0\n", "b.txt": "b0\n" },
      [
        [["edit_file", { path: "b.txt", oldString: "b0", newString: "b1" }]],
        [write("a.txt", "a1\n")],
        [write("a.txt", "a2\n")],
      ],
      [],
    );
    undo();
    undo();
    redo();
    expect(read("a.txt").toString()).toBe("a1\n");
    undo();
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["a0\n", "b1\n"]);
    expect(undo()).toContain("undid 1 file change");
    expect(read("b.txt").toString()).toBe("b0\n");
    expect(undo()).toContain("Nothing to undo");
  }, 120_000);
});

describe("/undo and /redo of more than one change", () => {
  it("can try the file of a turn again that was left alone", async () => {
    const { undo, redo, read, put } = await chat(
      { "a.txt": "a0\n", "b.txt": "b0\n" },
      [[write("a.txt", "a1\n"), write("b.txt", "b1\n")]],
      FULL_ACCESS,
    );
    put("b.txt", "mine\n");
    expect(undo()).toMatch(
      /undid 1 file change: restored a\.txt · left alone: b\.txt: .*\/undo --force tries it/u,
    );
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["a0\n", "mine\n"]);
    expect(undo()).toMatch(/^couldn't undo b\.txt: the file is not as Omega left it/u);
    put("b.txt", "b1\n");
    expect(undo()).toContain("undid 1 file change");
    expect(read("b.txt").toString()).toBe("b0\n");
    redo();
    redo();
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["a1\n", "b1\n"]);
  }, 120_000);

  it("tries the whole file again when its edits named it in two ways", async () => {
    const lines = Array.from({ length: 24 }, (_line, index) => `line ${index}\n`).join("");
    const { undo, read, put } = await chat(
      { "a.txt": lines, "b.txt": "b0\n" },
      [
        [
          write("b.txt", "b1\n"),
          ["edit_file", { path: "a.txt", oldString: "line 2\n", newString: "two\n" }],
          ["edit_file", { path: "./a.txt", oldString: "line 12\n", newString: "twelve\n" }],
        ],
      ],
      FULL_ACCESS,
    );
    put("a.txt", `${read("a.txt").toString()}mine\n`);
    expect(undo()).toContain("undid 1 file change");
    expect(undo(true)).toContain("undid 1 file change");
    expect(read("a.txt").toString()).toBe(lines);
  }, 120_000);

  it("goes to the files behind the links that Omega wrote and copied through", async () => {
    const { undo, redo, read, at } = await chat(
      {
        "a.txt": "a0\n",
        "b.txt": "b0\n",
        "c.txt": "c0\n",
        "to-a.txt": { linkTo: "a.txt" },
        "to-b.txt": { linkTo: "b.txt" },
      },
      [
        [
          ["file_move", { from: "c.txt", to: "to-a.txt", copy: true, overwrite: true }],
          write("to-b.txt", "b1\n"),
          ["file_delete", { path: "b.txt" }],
        ],
      ],
      FULL_ACCESS,
    );
    const now = (): (string | undefined)[] =>
      ["a.txt", "b.txt"].map((name) => (existsSync(at(name)) ? read(name).toString() : undefined));
    expect(now()).toEqual(["c0\n", undefined]);
    expect(undo()).toMatch(/undid 2 file changes: restored (?=.*\ba\.txt)(?=.*\bb\.txt)(?!.*to-)/u);
    expect(now()).toEqual(["a0\n", "b0\n"]);
    expect(redo()).toContain("removed b.txt");
    expect(now()).toEqual(["c0\n", undefined]);
    for (const link of ["to-a.txt", "to-b.txt"])
      expect(lstatSync(at(link)).isSymbolicLink()).toBe(true);
  }, 120_000);

  it("knows which edit it took back when every call has the same id", async () => {
    const { undo, read } = await chat(
      { "a.txt": "one\n", "b.txt": "b0\n" },
      [
        [["edit_file", { path: "b.txt", oldString: "b0", newString: "b1" }]],
        [write("a.txt", "x\n")],
        [["edit_file", { path: "a.txt", oldString: "x", newString: "one" }]],
        [["edit_file", { path: "a.txt", oldString: "one", newString: "y" }]],
      ],
      [],
      true,
    );
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["y\n", "b1\n"]);
    const left = [1, 2, 3, 4].map(() => {
      undo();
      return `${read("a.txt").toString()}${read("b.txt").toString()}`;
    });
    expect(left).toEqual(["one\nb1\n", "x\nb1\n", "one\nb1\n", "one\nb0\n"]);
  }, 120_000);

  it("puts an edit_file and a file_write of one file back in the order they were made", async () => {
    const { undo, redo, read } = await chat(
      { "a.txt": "a0\n" },
      [
        [["edit_file", { path: "a.txt", oldString: "a0", newString: "a1" }]],
        [write("a.txt", "a2\n")],
      ],
      [],
    );
    const steps = [undo, undo, redo, redo, undo, undo].map((step) => {
      step();
      return read("a.txt").toString();
    });
    expect(steps).toEqual(["a1\n", "a0\n", "a1\n", "a2\n", "a1\n", "a0\n"]);
  }, 120_000);
});

describe.each([
  ["in the default mode", []],
  ["with full access", FULL_ACCESS],
])("where /redo may write, %s", (_name, flags) => {
  it.each([
    ["the file is now a link to a new file outside", "n.txt", "n.txt"],
    ["its folder is now a link to outside", "d/n.txt", "d"],
  ])(
    "writes nothing when %s",
    async (_case, file, link) => {
      const outside = mkdtempSync(path.join(tmpdir(), "omega-undo-outside-"));
      cleanup.push(() => rmSync(outside, { recursive: true, force: true }));
      const { undo, redo, at, read } = await chat({}, [[write(file, "new\n")]], flags);
      undo();
      expect(existsSync(at(file))).toBe(false);
      rmSync(at(link), { recursive: true, force: true });
      symlinkSync(link === file ? path.join(outside, "n.txt") : outside, at(link));
      for (const force of [false, true])
        expect(redo(force)).toMatch(
          /^couldn't redo \S*n\.txt: it is outside the workspace, or in \.git/u,
        );
      expect(readdirSync(outside)).toEqual([]);
      rmSync(at(link));
      if (link !== file) mkdirSync(at(link));
      redo();
      expect(read(file).toString()).toBe("new\n");
    },
    120_000,
  );
});

describe("/undo after a hook changed the file Omega wrote", () => {
  const hooks = JSON.stringify({
    hooks: {
      PostToolUse: [
        { matcher: "file_write", command: ["/bin/sh", "-c", "echo formatted >> a.txt"] },
      ],
    },
  });
  const turn = [[write("a.txt", "new\n")]];

  it.each([
    ["in the default mode", []],
    ["with full access", FULL_ACCESS],
  ])(
    "counts what the hook did as Omega's, and a later change as somebody else's, %s",
    async (_mode, flags) => {
      const { undo, redo, read, put } = await chat(
        { "a.txt": "old\n", ".omega/hooks.json": hooks },
        turn,
        flags,
      );
      expect(read("a.txt").toString()).toBe("new\nformatted\n");
      expect(undo()).toContain("restored a.txt");
      expect(read("a.txt").toString()).toBe("old\n");
      redo();
      expect(read("a.txt").toString()).toBe("new\nformatted\n");
      put("a.txt", "new\nformatted\nmine\n");
      expect(undo()).toContain("the file is not as Omega left it");
      expect(read("a.txt").toString()).toBe("new\nformatted\nmine\n");
    },
    120_000,
  );
});
