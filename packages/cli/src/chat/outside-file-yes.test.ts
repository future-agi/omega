/** A yes to exactly one file outside the open folder: it does what stood on the card, and opens nothing else. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  JsonObject,
  ModelProvider,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolCall,
  ToolResult,
} from "@omega/core";
import { withBuiltInToolIdentity } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import {
  beginReply,
  createEditHistoryMiddleware,
  type ChatEditHistory,
} from "./edit-history-recorder.js";
import { describeEditStep, stepEditHistory } from "./edit-history-step.js";
import { askingAsLane } from "./lane-approval-origin.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { outsideFileMiddleware } from "./outside-file-write.js";
import { isChangedByHand, mayBeAskedAbout } from "./outside-folder-refusal.js";
import { PINNED_MAX_BYTES } from "./pinned-file.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { runAsBackgroundLane } from "./reduced-run-stop.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { summarizeToolResult } from "./tui/tool-result-summary.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const LINUX = process.platform === "linux";
let base: string;
let home: string;
let shop: string;
let notes: string;
let sandbox: ReadRootSandbox;
let answers: SessionToolApprovals;
let asked: ChatConfirmRequest[];
let history: ChatEditHistory;

const put = (file: string, text: string | Uint8Array): string => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
const textOf = (file: string): string => readFileSync(file, "utf8");

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-outside-yes-")));
  home = path.join(base, "nik");
  shop = path.join(home, "work", "shop");
  put(path.join(shop, "a.js"), "x\n");
  notes = put(path.join(home, "notes", "notes.txt"), "milk\nsecret plan\nbread\n");
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", "");
  sandbox = new ReadRootSandbox({ primaryRoot: shop, policyOptions: { confineShell: "off" } });
  answers = new SessionToolApprovals();
  asked = [];
  const reply = beginReply(1, "write it down");
  history = { undoStack: [], redoStack: [], reply: () => reply };
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await sandbox.dispose();
  rmSync(base, { recursive: true, force: true });
});

interface Options {
  readonly answer?: "no" | "once" | "chat";
  readonly meanwhile?: () => void;
  readonly mode?: ChatPermissionMode;
  readonly trusted?: boolean;
  readonly io?: Partial<ChatCommandIo>;
  readonly json?: boolean;
}
let calls = 0;

/** One call of the model: the gate, and then the tool with the middleware of the chat around it. */
async function call(
  toolName: string,
  args: JsonObject,
  { answer = "once", meanwhile, mode = "default", trusted = true, io, json = false }: Options = {},
): Promise<{
  readonly decision: ToolApprovalDecision;
  /** Undefined when the gate refused the call. */
  readonly result?: ToolResult;
  readonly toolRan?: boolean;
}> {
  calls += 1;
  const id = `call-${calls}`;
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: answers,
      confirm: async (request) => {
        asked.push(request);
        if (answer === "chat") void request.onApprovalScope?.("session");
        return answer !== "no";
      },
      ...io,
    },
    true,
    sandbox,
    json,
    () => [],
    undefined,
    true,
    () => mode,
    () => [],
    () => trusted,
  );
  const request = { id, callId: id, toolName, arguments: args, reason: "asks" };
  const decision: ToolApprovalDecision = await approve(
    asBuiltInCall(request as unknown as ToolApprovalRequest),
  );
  if (!decision.approved) return { decision };
  meanwhile?.();
  return { decision, ...(await run(id, toolName, args)) };
}

async function run(id: string, name: string, args: JsonObject) {
  let toolRan = false;
  const { last } = createEditHistoryMiddleware({ workspaceRoot: shop, history });
  const outside = outsideFileMiddleware(() => answers.outside);
  const context = { tool: { name, annotations: withBuiltInToolIdentity(name, {}) } } as never;
  const toolCall = { id, name, arguments: args };
  const result = await last.wrapToolExecution!(
    toolCall,
    () =>
      outside.wrapToolExecution!(
        toolCall,
        async () => {
          toolRan = true;
          const file = String(args["path"]);
          return await sandbox.writeFile(file, String(args["content"])).then(
            (): ToolResult => ({ id, name, ok: true, content: {} }),
            (error: Error): ToolResult => ({ id, name, ok: false, content: error.message }),
          );
        },
        context,
      ),
    context,
  );
  return { result, toolRan };
}

const rowsOf = (request: ChatConfirmRequest | undefined): readonly string[] =>
  request?.outsideFolder?.rows ?? [];

describe("a yes to one file outside", () => {
  it("writes a new file, and the card says where", async () => {
    const file = path.join(home, "notes", "new.txt");
    const { result, toolRan } = await call("file_write", { path: file, content: "eggs\n" });
    expect(textOf(file)).toBe("eggs\n");
    expect(statSync(file).mode & 0o111).toBe(0);
    expect(toolRan).toBe(false);
    expect(result).toMatchObject({
      ok: true,
      content: { path: file, change: "new file", linesAdded: 1, linesRemoved: 0 },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      command: `write ${file}`,
      workspaceContained: false,
      grants: ["session"],
      outsideFolder: {
        command: "write new.txt",
        rows: [`outside the open folder shop: ${file}`],
      },
      yes: {
        title: "make a file outside shop",
        again: "further changes to new.txt, until you close Omega",
      },
    });
    expect(readdirSync(path.dirname(file)).sort()).toEqual(["new.txt", "notes.txt"]);
  });

  it("changes a part, and adds at the end; the model hears nothing of the text", async () => {
    const edit = await call("edit_file", { path: notes, oldString: "milk", newString: "oat milk" });
    const more = await call("file_write", { path: notes, content: "eggs\n", mode: "append" });
    expect(textOf(notes)).toBe("oat milk\nsecret plan\nbread\neggs\n");
    expect(asked[0]!.command).toBe(`edit ${notes}`);
    expect(asked[0]!.detail).toContain("-milk");
    for (const { result } of [edit, more]) {
      expect(result).toMatchObject({ ok: true, content: { change: "changed" } });
      expect(summarizeToolResult("edit_file", result!.content)).toBe(
        "changed outside the open folder · +1 −" + (result === edit.result ? "1" : "0"),
      );
      expect(JSON.stringify(result)).not.toMatch(/secret|plan|bread|milk/u);
    }
    // A yes to a write is no yes to a read, and the file tools reach no more than before.
    await expect(sandbox.readFile(notes)).rejects.toThrow();
    await expect(sandbox.writeFile(notes, "")).rejects.toThrow();
  });

  it("keeps the rights of the file, and its text after a no", async () => {
    chmodSync(notes, 0o600);
    await call("file_write", { path: notes, content: "eggs\n", mode: "append" });
    expect(statSync(notes).mode & 0o777).toBe(0o600);
    const { decision } = await call(
      "file_write",
      { path: notes, content: "more\n", mode: "append" },
      { answer: "no" },
    );
    expect(decision.approved).toBe(false);
    expect(textOf(notes)).toBe("milk\nsecret plan\nbread\neggs\n");
  });

  it.skipIf(process.getuid?.() === 0)(
    "asks nothing about a file that the person may not change",
    async () => {
      chmodSync(notes, 0o444);
      const args = { path: notes, content: "eggs\n", mode: "append" };
      const { decision } = await call("file_write", args);
      expect(asked).toEqual([]);
      expect(decision.reason).toContain("you have no right to change it there");
      // Nor when the right went between the card and the write.
      chmodSync(notes, 0o644);
      const { result } = await call("file_write", args, {
        meanwhile: () => chmodSync(notes, 0o444),
      });
      expect(result?.ok).toBe(false);
      expect(textOf(notes)).toBe("milk\nsecret plan\nbread\n");
    },
  );

  const otherGroup = process.getgroups?.().find((group) => group !== process.getgid?.());
  it.runIf(otherGroup !== undefined)("keeps the group a file is shared with", async () => {
    chownSync(notes, process.getuid!(), otherGroup!);
    chmodSync(notes, 0o660);
    await call("file_write", { path: notes, content: "eggs\n", mode: "append" });
    expect(textOf(notes)).toContain("eggs");
    expect([statSync(notes).gid, statSync(notes).mode & 0o777]).toEqual([otherGroup, 0o660]);
  });

  it.skipIf(process.getuid === undefined || process.getuid() === 0)(
    "asks nothing about a file whose group has rights and is not the person's",
    async () => {
      const person = process as unknown as { getgroups(): number[]; getgid(): number };
      vi.spyOn(person, "getgroups").mockReturnValue([]);
      vi.spyOn(person, "getgid").mockReturnValue(statSync(notes).gid + 1);
      const args = { path: notes, content: "eggs\n", mode: "append" };
      chmodSync(notes, 0o640);
      const { decision } = await call("file_write", args);
      expect(asked).toEqual([]);
      expect(decision.reason).toContain(
        "you are not in its group, which would lose its rights to the file",
      );
      // Where the group may do no more than everybody, nothing is lost.
      chmodSync(notes, 0o644);
      const { result } = await call("file_write", args);
      expect(result?.ok).toBe(true);
      expect(textOf(notes)).toContain("eggs");
    },
  );

  it("asks nothing about a text that is too long to show, and says how to write it in parts", async () => {
    const long = "x".repeat(1_000_000);
    for (const args of [
      { path: notes, content: long, mode: "append" },
      { path: path.join(path.dirname(notes), "long.txt"), content: long },
    ]) {
      const { decision } = await call("file_write", args);
      expect(asked).toEqual([]);
      expect(decision).toMatchObject({ approved: false, metadata: { posture: "card-limit" } });
      expect(decision.reason).toContain("Write the file in parts");
      expect(decision.reason).not.toMatch(/bread|secret|milk/u);
    }
    expect(textOf(notes)).toBe("milk\nsecret plan\nbread\n");
    expect(existsSync(path.join(path.dirname(notes), "long.txt"))).toBe(false);
  });

  it("asks nothing when the text to replace is not there, says nothing of the file, and names the way", async () => {
    const { decision } = await call("edit_file", {
      path: notes,
      oldString: "secret plam",
      newString: "x",
    });
    expect(asked).toEqual([]);
    expect(decision.reason).toContain("the text to replace is not in it, or more than once");
    expect(decision.reason).toContain(`/add-dir --write ${path.dirname(notes)}`);
    expect(decision.reason).toContain("to write the whole file would lose its other text");
    expect(decision.reason).not.toMatch(/secret|bread|line \d/u);
    const gone = path.join(home, "notes", "gone.txt");
    const second = await call("edit_file", { path: gone, oldString: "a", newString: "b" });
    expect(second.decision.reason).toMatch(/Omega did not ask: there is no such file\.$/u);
  });

  it("over the whole file says how much goes, first, and counts only once", async () => {
    for (const _again of [1, 2]) {
      writeFileSync(notes, "milk\nsecret plan\nbread\n");
      const { result } = await call(
        "file_write",
        { path: notes, content: "eggs\n" },
        { answer: "chat" },
      );
      expect(result?.ok).toBe(true);
      expect(textOf(notes)).toBe("eggs\n");
    }
    expect(asked).toHaveLength(2);
    expect(asked[1]!.grants).toEqual([]);
    expect(asked[1]!.yes).toMatchObject({
      title: "replace a whole file outside shop",
      always: "it replaces the whole file",
    });
    expect(rowsOf(asked[1])).toEqual([
      "whole file replaced, 3 lines go",
      `outside the open folder shop: ${notes}`,
    ]);
    expect(asked[1]!.detail).toContain("-secret plan");
  });

  it("goes by the place a link leads to, and says so", async () => {
    const link = path.join(shop, "my-notes");
    symlinkSync(path.dirname(notes), link);
    await call("file_write", { path: "my-notes/new.txt", content: "eggs\n" });
    const real = path.join(path.dirname(notes), "new.txt");
    expect(rowsOf(asked[0])).toEqual([
      `outside the open folder shop: ${real}`,
      `a link leads there from ${path.join(link, "new.txt")}`,
    ]);
    expect(textOf(real)).toBe("eggs\n");
  });
});

it("a link from outside into the open folder is no file outside", async () => {
  const link = path.join(home, "notes", "code");
  symlinkSync(shop, link);
  const { decision } = await call("file_write", { path: path.join(link, "a.js"), content: "y\n" });
  expect(asked).toEqual([]);
  expect(decision.reason).toContain("Omega can change it there under its real path");
  expect(textOf(path.join(shop, "a.js"))).toBe("x\n");
});

describe("the answer for the chat", () => {
  const add = (file: string, options?: Options) =>
    call("file_write", { path: file, content: "more\n", mode: "append" }, options);

  it("covers further changes to exactly this file", async () => {
    await add(notes, { answer: "chat" });
    await add(notes);
    await call("edit_file", { path: notes, oldString: "bread", newString: "rye" });
    expect(asked).toHaveLength(1);
    expect(textOf(notes)).toBe("milk\nsecret plan\nrye\nmore\nmore\n");
    // Another file beside it, one of the same name elsewhere, and the whole of this one.
    await add(put(path.join(home, "notes", "b.txt"), ""));
    await add(put(path.join(home, "work", "notes.txt"), ""));
    await call("file_write", { path: notes, content: "all new\n" });
    expect(asked).toHaveLength(4);
    // The text that gets on the card is not opened for the file tools either.
    await expect(sandbox.readFile(notes)).rejects.toThrow();
  });

  it("is listed, and ends one by one, with /mode default and with the chat", async () => {
    await add(notes, { answer: "chat" });
    expect(answers.allowed).toEqual([`changes to the one file ${notes}`]);
    expect(answers.copy().outside.allowsForChat(notes)).toBe(true);
    for (const end of [
      () => answers.outside.forget(notes),
      () => answers.outside.forget("notes.txt"),
      () => answers.outside.forget("~/notes/notes.txt"),
      () => answers.clearEdits(),
      () => answers.clear(),
    ]) {
      end();
      expect(answers.allowed).toEqual([]);
      asked.length = 0;
      await add(notes, { answer: "chat" });
      expect(asked).toHaveLength(1);
    }
  });

  it("is not offered in a folder without trust, nor kept from a folder that lost it", async () => {
    await add(notes, { trusted: false });
    expect(asked[0]).toMatchObject({ grants: [], askedForLackOfTrust: true });
    await add(notes, { answer: "chat" });
    await add(notes, { trusted: false });
    expect(asked).toHaveLength(3);
  });

  it.each<[string, () => string, string, string]>([
    [
      "a file that programs load",
      () => path.join(home, "p", "package.json"),
      "{}\n",
      "programs load",
    ],
    ["a file that steers Omega", () => path.join(home, "p", "AGENTS.md"), "x\n", "AGENTS.md"],
    ["a script", () => path.join(home, "p", "run.sh"), "x\n", "run.sh can be started"],
    [
      "a file that a double click starts",
      () => path.join(home, "p", "a.hta"),
      "x\n",
      "a.hta can be",
    ],
    ["a script by its first line", () => path.join(home, "p", "run"), "#!/bin/sh\n", "run can be"],
  ])("is not offered for %s", async (_name, file, text, why) => {
    put(file(), text);
    await add(file());
    expect(asked[0]!.grants).toEqual([]);
    expect(asked[0]!.yes!.always).toContain(why);
    expect(textOf(file())).toBe(`${text}more\n`);
  });

  it("is not offered for a file with the right to run, nor in another git project", async () => {
    const tool = put(path.join(home, "p", "tool"), "x\n");
    chmodSync(tool, 0o755);
    await add(tool);
    expect(asked[0]!.yes!.always).toBe("tool can be started as a program");
    mkdirSync(path.join(home, "blog", ".git"), { recursive: true });
    await add(put(path.join(home, "blog", "posts", "a.md"), "x\n"));
    expect(asked[1]!.yes!.always).toBe("it belongs to another project, blog");
    expect(asked.map(({ grants }) => grants)).toEqual([[], []]);
    // One with settings of Omega and without git, and not the home folder, which has them for the person.
    mkdirSync(path.join(home, "site", ".omega"), { recursive: true });
    mkdirSync(path.join(home, ".omega"));
    await add(put(path.join(home, "site", "a.md"), "x\n"));
    expect(asked[2]!.yes!.always).toBe("it belongs to another project, site");
    await add(notes);
    expect(asked[3]!.grants).toEqual(["session"]);
    asked.length = 2;
    // The project the open folder is a part of is not another one.
    mkdirSync(path.join(home, "work", ".git"));
    await add(put(path.join(home, "work", "readme.md"), "x\n"));
    expect(asked[2]!.grants).toEqual(["session"]);
  });
});

describe("what a yes never covers", () => {
  it.each([
    ".zshrc",
    ".config/tool/settings.json",
    "notes/.env",
    "notes/prod.env",
    "notes/server.pem",
    "notes/secrets/a.txt",
    "Library/Preferences/a.plist",
    "Applications/a.txt",
    "_vimrc",
    "bin/tool",
    "AppData/Roaming/a.txt",
    "Documents/PowerShell/profile.txt",
    "Documents/WindowsPowerShell/a.txt",
    "x/Startup/a.txt",
    "x/LaunchAgents/a.plist",
    "tools/thing",
    "omega-home/state.txt",
  ])("%s", async (name) => {
    vi.stubEnv("PATH", `${path.join(home, "tools")}${path.delimiter}${process.env["PATH"]}`);
    vi.stubEnv("OMEGA_HOME", path.join(home, "omega-home"));
    const file = put(path.join(home, name), "x\n");
    const { decision } = await call("file_write", { path: file, content: "y\n" });
    expect(asked).toEqual([]);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("lies outside the folder that is open here");
    expect(decision.reason).toContain("change it yourself");
    expect(textOf(file)).toBe("x\n");
  });

  it("the places of the system, the top of a disk, and the home of another person", () => {
    for (const home of ["/home/ana", "/Users/ana", "/root", "/var/home/ana"]) {
      vi.stubEnv("HOME", home);
      for (const file of [
        "/etc/hosts",
        "/usr/local/share/a.txt",
        "/var/spool/cron/crontabs/ana",
        "/proc/self/environ",
        "/Library/LaunchDaemons/a.plist",
        "/mnt/c/Windows/System32/a.txt",
        "/mnt/c/Program Files (x86)/a/b.txt",
        "/home/dev/notes.txt",
        "/Users/dev/notes.txt",
        "/var/home/dev/notes.txt",
      ])
        expect(isChangedByHand(file), `${file} with ${home}`).toBe(true);
      expect(isChangedByHand(`${home}/notes/a.txt`), home).toBe(false);
    }
    expect(isChangedByHand(["/Users", "Shared/a.txt"].join("/"))).toBe(false);
    expect(mayBeAskedAbout("/a.txt", "/a.txt")).toBe(false);
    expect(mayBeAskedAbout("/dev/fd/3", notes)).toBe(false);
    expect(mayBeAskedAbout(notes, notes)).toBe(true);
    vi.stubEnv("HOME", home);
    expect(mayBeAskedAbout(path.join(home, "a.txt"), path.join(home, "a.txt"))).toBe(true);
  });

  it("a delete, a move, a new folder, and bytes that no card can show", async () => {
    for (const [tool, args] of [
      ["file_delete", { path: notes }],
      ["file_move", { from: notes, to: path.join(home, "notes", "b.txt") }],
      ["file_write", { path: path.join(home, "none", "a.txt"), content: "x" }],
      ["file_write", { path: notes, content: "eA==", encoding: "base64" }],
      ["file_write", { path: notes, content: "a\0b" }],
    ] as const) {
      expect((await call(tool, args as JsonObject)).decision.approved, tool).toBe(false);
    }
    expect(asked).toEqual([]);
    expect(existsSync(path.join(home, "none"))).toBe(false);
  });

  it.each<[string, string, () => void]>([
    [
      "a file with a second name",
      "a second name somewhere else",
      () => linkSync(put(path.join(home, ".profile"), "x\n"), path.join(home, "notes", "x.txt")),
    ],
    ["a folder", "it is a folder", () => mkdirSync(path.join(home, "notes", "x.txt"))],
    [
      "a very large file",
      "larger than 8 MB",
      () => void put(path.join(home, "notes", "x.txt"), Buffer.alloc(PINNED_MAX_BYTES + 1, "a")),
    ],
    [
      "a file that is no text",
      "no text file",
      () => void put(path.join(home, "notes", "x.txt"), Buffer.from([0xff, 0xfe, 0x00])),
    ],
    ...(process.platform === "win32"
      ? []
      : [
          [
            "a pipe",
            "not an ordinary file",
            () => void execFileSync("mkfifo", [path.join(home, "notes", "x.txt")]),
          ] as [string, string, () => void],
        ]),
  ])("%s", async (_name, why, make) => {
    make();
    const { decision } = await call("file_write", {
      path: path.join(home, "notes", "x.txt"),
      content: "y\n",
      mode: "append",
    });
    expect(asked).toEqual([]);
    expect(decision.reason).toContain(why);
  });
});

describe("only a person at this chat, on this card", () => {
  const args = (): JsonObject => ({ path: notes, content: "more\n", mode: "append" });
  const untouched = "milk\nsecret plan\nbread\n";

  it("nobody is asked where nobody can answer", async () => {
    for (const options of [
      { io: { nobodyAnswers: true } },
      { io: { oneShot: true } },
      { json: true },
    ] satisfies Options[]) {
      const { decision } = await call("file_write", args(), options);
      expect(decision.approved).toBe(false);
      expect(decision.reason).toContain("lies outside the folder that is open here");
    }
    // A helper with a gate of its own asks through the card of the chat, and its tools write no file outside.
    const lane = await askingAsLane(
      (confirm) => confirm,
      () => call("file_write", args()),
    );
    expect(lane.decision.reason).toContain("lies outside the folder that is open here");
    expect(asked).toEqual([]);
  });

  it("no mode stands for the yes", async () => {
    const plan = await call("file_write", args(), { mode: "plan" });
    expect(plan.decision.approved).toBe(false);
    // Full access asks nobody, and the file tool refuses the place as before.
    const full = await call("file_write", args(), { mode: "full-access" });
    expect(full.toolRan).toBe(true);
    expect(full.result?.ok).toBe(false);
    expect(asked).toEqual([]);
    expect(textOf(notes)).toBe(untouched);
    await call("file_write", args(), { mode: "auto-edit", answer: "no" });
    expect(asked).toHaveLength(1);
    expect(textOf(notes)).toBe(untouched);
  });

  it("a yes is for one call as it stood there, and is over with the next message", async () => {
    const allow = (id: string): void =>
      answers.outside.allow(id, { name: "file_write", arguments: args() }, () => {
        throw new Error("ran");
      });
    allow("a");
    expect((await run("a", "file_write", { ...args(), content: "other\n" })).toolRan).toBe(true);
    expect((await run("a", "file_write", args())).toolRan).toBe(true);
    allow("b");
    answers.nextMessage("go on");
    expect((await run("b", "file_write", args())).toolRan).toBe(true);
    allow("c");
    expect((await runAsBackgroundLane(() => run("c", "file_write", args()))).toolRan).toBe(true);
    expect(textOf(notes)).toBe(untouched);
  });
});

describe("between the yes and the write", () => {
  it("a folder that became a link is not followed", async () => {
    const other = put(path.join(home, "other", "notes.txt"), "mine\n");
    const folder = path.dirname(notes);
    const { result } = await call(
      "file_write",
      { path: notes, content: "more\n", mode: "append" },
      {
        meanwhile: () => {
          renameSync(folder, `${folder}-before`);
          symlinkSync(path.dirname(other), folder);
        },
      },
    );
    expect(result?.ok).toBe(false);
    expect(textOf(other)).toBe("mine\n");
    expect(readdirSync(path.dirname(other))).toEqual(["notes.txt"]);
    expect(textOf(`${folder}-before/notes.txt`)).toBe("milk\nsecret plan\nbread\n");
  });

  it("a link that leads nowhere is not asked about, and nothing is made behind it", async () => {
    const link = path.join(home, "notes", "soon.txt");
    symlinkSync(path.join(home, "none.txt"), link);
    const { decision } = await call("file_write", { path: link, content: "x\n" });
    expect(asked).toEqual([]);
    expect(decision.reason).toContain("It is a link that leads nowhere");
    expect(existsSync(path.join(home, "none.txt"))).toBe(false);
  });

  it("a file that became a link, a second name or a folder is left alone", async () => {
    const secret = put(path.join(home, ".profile"), "mine\n");
    for (const swap of [
      () => symlinkSync(secret, notes),
      () => linkSync(secret, notes),
      () => mkdirSync(notes),
    ]) {
      const { result } = await call(
        "file_write",
        { path: notes, content: "more\n", mode: "append" },
        {
          meanwhile: () => {
            rmSync(notes);
            swap();
          },
        },
      );
      expect(result?.ok).toBe(false);
      expect(JSON.stringify(result)).toContain("Nothing was written");
      expect(textOf(secret)).toBe("mine\n");
      rmSync(notes, { recursive: true });
      put(notes, "milk\n");
    }
  });

  it("what the person changed meanwhile stays: an edit fits it, a whole new text is not written", async () => {
    const meanwhile = (): void => writeFileSync(notes, "milk\nbread\ncall mum\n");
    const edit = { path: notes, oldString: "bread", newString: "rye" };
    expect((await call("edit_file", edit, { meanwhile })).result?.ok).toBe(true);
    expect(textOf(notes)).toBe("milk\nrye\ncall mum\n");
    const whole = await call("file_write", { path: notes, content: "eggs\n" }, { meanwhile });
    expect(whole.result?.ok).toBe(false);
    expect(JSON.stringify(whole.result)).toContain("it has changed since the question");
    expect(textOf(notes)).toBe("milk\nbread\ncall mum\n");
    const rm = await call("edit_file", edit, { meanwhile: () => rmSync(notes) });
    expect(rm.result?.ok).toBe(false);
    expect(existsSync(notes)).toBe(false);
  });

  it.runIf(LINUX && process.getuid?.() !== 0)(
    "a folder that cannot be written is said",
    async () => {
      const folder = path.dirname(notes);
      const { result } = await call(
        "file_write",
        { path: notes, content: "more\n", mode: "append" },
        { meanwhile: () => chmodSync(folder, 0o500) },
      );
      chmodSync(folder, 0o700);
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).toContain("you have no right to change it there");
    },
  );
});

describe("/undo", () => {
  const step = (command: "undo" | "redo", force = false): string =>
    describeEditStep(
      command,
      stepEditHistory(command, history, { workspaceRoot: shop, wholeReply: false, force })!,
    );

  it("brings the text back, and /redo the change", async () => {
    await call("edit_file", { path: notes, oldString: "milk", newString: "oat milk" });
    expect(step("undo")).toContain(notes);
    expect(textOf(notes)).toBe("milk\nsecret plan\nbread\n");
    step("redo");
    expect(textOf(notes)).toBe("oat milk\nsecret plan\nbread\n");
  });

  it("removes a file that was new", async () => {
    const file = path.join(home, "notes", "new.txt");
    await call("file_write", { path: file, content: "eggs\n" });
    step("undo");
    expect(existsSync(file)).toBe(false);
  });

  it("leaves a file alone that the person changed, and a forced one is copied out of the project", async () => {
    await call("edit_file", { path: notes, oldString: "milk", newString: "oat milk" });
    writeFileSync(notes, "my own\n");
    expect(step("undo")).toContain("in Omega's folder in your home");
    expect(textOf(notes)).toBe("my own\n");
    const old = put(path.join(home, ".omega", "undo-copies", "2020-01-01T00-00-00-000Z-a"), "old");
    utimesSync(old, 0, 0);
    step("undo", true);
    expect(textOf(notes)).toBe("milk\nsecret plan\nbread\n");
    const [copy, ...more] = readdirSync(path.dirname(old));
    expect(more).toEqual([]);
    expect(textOf(path.join(path.dirname(old), copy!))).toBe("my own\n");
    expect(statSync(path.join(path.dirname(old), copy!)).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(shop, ".omega"))).toBe(false);
  });

  it("does not follow a folder that became a link", async () => {
    await call("edit_file", { path: notes, oldString: "milk", newString: "oat milk" });
    const folder = path.dirname(notes);
    const other = put(path.join(home, "other", "notes.txt"), textOf(notes));
    renameSync(folder, `${folder}-before`);
    symlinkSync(path.dirname(other), folder);
    step("undo", true);
    expect(textOf(other)).toBe("oat milk\nsecret plan\nbread\n");
  });
});

it("the whole way through a chat: the card, the file, and what the model hears", async () => {
  const heard: string[] = [];
  let shown = "";
  const provider: ModelProvider = {
    id: "fixture-tools",
    supports: ["text"],
    generate: async (request) => {
      const isFirst = !request.messages.some(({ role }) => role === "assistant");
      heard.push(JSON.stringify(request.messages));
      return isFirst && (request.tools ?? []).length > 0
        ? {
            content: "",
            toolCalls: [
              {
                id: "edit-1",
                name: "edit_file",
                arguments: { path: "~/notes/notes.txt", oldString: "milk", newString: "oat milk" },
              } as ToolCall,
            ],
          }
        : { content: "done" };
    },
  };
  const lines = ["put oat milk on my list", "y", "/permissions", "/exit"];
  const code = await chatCommand(
    [
      "--no-tui",
      "--model",
      "fixture-tools",
      "--session",
      "outside",
      "--trust-directory",
      "trusted",
    ],
    {
      stdout: {
        write: (chunk: string) => {
          shown += chunk;
          return true;
        },
      },
      isTty: true,
      workspace: shop,
      provider,
      stdin: (async function* () {
        for (const line of lines) {
          if (line === "y")
            await vi.waitFor(() => expect(shown).toContain("apply this edit?"), 20_000);
          yield line;
        }
      })(),
    },
  );
  expect(code).toBe(0);
  expect(shown).toContain(`outside the open folder shop: ${notes}`);
  expect(textOf(notes)).toBe("oat milk\nsecret plan\nbread\n");
  expect(heard.at(-1)).toContain("linesAdded");
  expect(heard.join("")).not.toMatch(/secret plan|bread/u);
}, 60_000);

describe("the answer for this chat, in a real chat", () => {
  /** Each message "add …" makes one call that adds a line. The card is answered for the chat every time. */
  async function chat(lines: readonly string[]): Promise<number> {
    let cards = 0;
    const provider: ModelProvider = {
      id: "fixture-tools",
      supports: ["text"],
      generate: async ({ messages, tools }) => {
        const from = messages.map((message) => message.role).lastIndexOf("user");
        const isDone = messages.slice(from).some(({ role }) => role === "assistant");
        const wants = JSON.stringify(messages[from]).includes("add ") && (tools ?? []).length > 0;
        calls += 1;
        return !wants || isDone
          ? { content: "done" }
          : {
              content: "",
              toolCalls: [
                {
                  id: `add-${calls}`,
                  name: "file_write",
                  arguments: { path: notes, content: "more\n", mode: "append" },
                } as ToolCall,
              ],
            };
      },
    };
    const code = await chatCommand(
      ["--no-tui", "--model", "fixture-tools", "--session", "ends", "--trust-directory", "trusted"],
      {
        stdout: { write: () => true },
        isTty: true,
        workspace: shop,
        provider,
        confirm: async (request) => {
          cards += 1;
          await request.onApprovalScope?.("session");
          return true;
        },
        stdin: (async function* () {
          yield* lines;
          yield "/exit";
        })(),
      },
    );
    expect(code).toBe(0);
    return cards;
  }
  const added = (): number => textOf(notes).split("more\n").length - 1;

  it("holds from message to message, and not in the same chat opened again", async () => {
    expect(await chat(["add one", "add two"])).toBe(1);
    expect(added()).toBe(2);
    expect(await chat(["add three"])).toBe(1);
    expect(added()).toBe(3);
  }, 60_000);

  it.each(["/new", "/clear context", "/mode default", "/approve clear"])(
    "ends with %s",
    async (end) => {
      expect(await chat(["add one", end, "add two", "add three"])).toBe(2);
      expect(added()).toBe(3);
    },
    60_000,
  );
});
