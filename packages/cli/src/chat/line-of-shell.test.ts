/** A shell that `terminal_exec` starts with a line gets the stricter of two answers: that of the call and that of its line. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolApprovalRequest } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { makeChatApproveTool, outsideWorkspacePathForWorkspace } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { lineOfShell } from "./line-of-shell.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

const top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-line-of-shell-")));
const root = path.join(top, "project");
mkdirSync(path.join(root, "src"), { recursive: true });
mkdirSync(path.join(top, "other"));
writeFileSync(path.join(root, "src", "a.js"), "");
writeFileSync(path.join(top, "other", "b.js"), "");
afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
const OTHER = path.join(top, "other", "b.js").replaceAll("\\", "/");

const outside = (toolName: string, args: object): string | undefined =>
  outsideWorkspacePathForWorkspace(
    asBuiltInCall({
      toolCallId: "call",
      toolName,
      arguments: args,
    } as unknown as ToolApprovalRequest),
    root,
  );
const inShell = (command: string) => outside("shell", { command });
const inProgram = (command: string, ...args: string[]) =>
  outside("terminal_exec", { command, args });

const LINES_OUTSIDE = [
  `cat ${OTHER}`,
  `ls && cat ${OTHER}`,
  `echo x > ${OTHER}`,
  `cp src/a.js ${OTHER}`,
  `node ${OTHER}`,
  "cd .. && ls",
  "cat ../other/b.js",
  `for f in ${OTHER}; do cat $f; done`,
];
const LINES_INSIDE = [
  "ls",
  "npm test",
  "cat src/a.js | head -5",
  "cd src && ls",
  "echo hi > out.txt",
  "node src/a.js > /dev/null 2>&1",
  "grep -rn TODO src",
  "git add -A && git commit -m 'one: two'",
];
/** Ways to start a shell with a line. */
const FORMS = [
  ["bash", "-lc"],
  ["bash", "-c"],
  ["sh", "-lc"],
  ["zsh", "-lc"],
  ["bash", "-cl"],
  ["bash", "--login", "-c"],
  ["bash", "-l", "-c"],
  ["bash", "--norc", "-elc"],
  ["bash", "-o", "pipefail", "-lc"],
  ["bash", "-lco", "pipefail"],
  ["bash", "-lc", "--"],
  ["/bin/bash", "-lc"],
  ["rbash", "-c"],
  ["/usr/local/bin/bash-5.2", "-lc"],
  ["fish", "-c"],
  ["fish", "-C", "ls", "-c"],
  ["fish", "--command"],
  ["C:\\Program Files\\Git\\bin\\bash.exe", "-lc"],
  ["wsl", "bash", "-lc"],
  ["wsl", "-d", "Ubuntu", "--", "bash", "-lc"],
];

describe("the line of a shell that terminal_exec starts", () => {
  it.each(LINES_OUTSIDE)("leads outside as in the shell tool: %s", (line) => {
    expect(inShell(line)).toBeDefined();
    expect(inProgram("bash", "-lc", line)).toBe(inShell(line));
    expect(outside("terminal_exec", { command: `bash -lc '${line}'` })).toBe(inShell(line));
  });

  it.each(LINES_INSIDE)("stays inside as in the shell tool: %s", (line) => {
    expect(inShell(line)).toBeUndefined();
    expect(inProgram("bash", "-lc", line)).toBeUndefined();
  });

  it.each(FORMS.map((words) => [words.join(" "), words] as const))(
    "is found behind %s",
    (_name, [program = "", ...options]) => {
      expect(lineOfShell([program, ...options, "cat x"])).toMatch(/(?:^|\n)cat x$/);
      expect(inProgram(program, ...options, `cat ${OTHER}`)).toBeDefined();
      expect(inProgram(program, ...options, "cat src/a.js")).toBeUndefined();
    },
  );

  it("has the words behind it and the files of its options as well", () => {
    expect(inProgram("bash", "-lc", 'cat "$1"', "name", OTHER)).toBeDefined();
    expect(inProgram("bash", "--rcfile", OTHER, "-ic", "ls")).toBeDefined();
    expect(inProgram("bash", "-lc", 'cat "$1"', "name", "src/a.js")).toBeUndefined();
  });

  it.each([
    [["node", "-c", "a.js"]],
    [["bash"]],
    [["bash", "build.sh", "-c", "x"]],
    [["bash", "-s"]],
    [["bash", "-lc"]],
    [["git", "commit", "-m", "bash -lc x"]],
    [["wsl", "ls"]],
    [["fish", "a.fish"]],
    [["shfmt", "-c", "x"]],
    [[]],
  ])("is no such line: %j", (argv) => {
    expect(lineOfShell(argv)).toBeUndefined();
  });

  /** What the chat does with a call; the person says no to a card. */
  async function answerTo(
    toolName: string,
    args: object,
    trusted = true,
  ): Promise<"runs" | "asks"> {
    const sandbox = new ReadRootSandbox({
      primaryRoot: root,
      policyOptions: { confineShell: "off" },
    });
    let cards = 0;
    const approve = makeChatApproveTool(
      {
        env: {},
        stdout: { write: () => true },
        sessionToolApprovals: new SessionToolApprovals(),
        confirm: async () => {
          cards += 1;
          return false;
        },
      } as never,
      true,
      sandbox,
      false,
      () => [],
      undefined,
      true,
      () => "default",
      () => [],
      () => trusted,
    );
    const call = { id: "a", callId: "c", reason: "test", toolName, arguments: args };
    const { approved } = await approve(asBuiltInCall(call as unknown as ToolApprovalRequest));
    await sandbox.dispose();
    expect(approved).toBe(cards === 0);
    return approved ? "runs" : "asks";
  }

  it.each([
    ["ls", "runs"],
    ["node src/a.js", "runs"],
    ["echo hi > out.txt", "asks"],
    ["cp src/a.js src/b.js", "asks"],
    [`cat ${OTHER}`, "asks"],
    [`echo x > ${OTHER}`, "asks"],
    ["cd .. && echo x > other/c.js", "asks"],
  ])("gets the answer of the shell tool in a trusted folder: %s", async (command, answer) => {
    expect(await answerTo("shell", { command })).toBe(answer);
    expect(await answerTo("terminal_exec", { command: "bash", args: ["-lc", command] })).toBe(
      answer,
    );
    expect(await answerTo("terminal_exec", { command: `bash -lc '${command}'` })).toBe(answer);
  });

  it.each([`cat ${OTHER}`, `echo x > ${OTHER}`, "cd .. && ls", "echo hi > out.txt"])(
    "asks in every form: %s",
    async (line) => {
      for (const [command, ...options] of FORMS)
        expect(
          await answerTo("terminal_exec", { command, args: [...options, line] }),
          [command, ...options].join(" "),
        ).toBe("asks");
    },
  );

  it("is still asked about where the call itself is asked about", async () => {
    for (const [command, ...args] of [
      ["bash", "-lc", OTHER],
      ["bash", "-lc", `${OTHER} a`],
      ["bash", "-c", "ls"],
    ])
      expect(await answerTo("terminal_exec", { command, args }), args.join(" ")).toBe("asks");
    const stdin = "all:\n\techo x\n";
    expect(
      await answerTo("terminal_exec", { command: "bash", args: ["-lc", "make -f -"], stdin }),
    ).toBe("asks");
  });

  it("is asked about unread when it is very long", async () => {
    const args = (count: number) => ["-lc", `echo ${"word ".repeat(count)}`];
    expect(await answerTo("terminal_exec", { command: "bash", args: args(100) })).toBe("runs");
    expect(await answerTo("terminal_exec", { command: "bash", args: args(4_000) })).toBe("asks");
  });

  it("is still asked about in a folder that is not trusted", async () => {
    for (const [command, ...options] of FORMS)
      for (const line of ["git status", "npx --no-install tsc --version", "echo hi > out.txt"])
        expect(
          await answerTo("terminal_exec", { command, args: [...options, line] }, false),
          [command, ...options, line].join(" "),
        ).toBe("asks");
  });

  describe("a command in brackets", () => {
    const FORMS_OF_BRACKETS = [
      (line: string) => `(${line})`,
      (line: string) => `( ${line} )`,
      (line: string) => `((${line}))`,
      (line: string) => `(true; ${line})`,
      (line: string) => `(${line}) | head -3`,
      (line: string) => `echo a && (${line}) && echo b`,
      (line: string) => `if true; then (${line}); fi`,
      (line: string) => `{ (${line}); }`,
      (line: string) => `!(${line})`,
      (line: string) => `case a in a) ${line};; esac`,
    ];
    const PLACES = ["..", "../..", "~", "/", "/etc", "/tmp", "/home", "../other", "../other/b.js"];
    const COMMANDS = [
      (place: string) => `grep -rhs WORD ${place}`,
      (place: string) => `ls ${place}`,
      (place: string) => `cat ${place}`,
      (place: string) => `tar cf x.tar ${place}`,
      (place: string) => `find ${place}`,
      (place: string) => `cp src/a.js ${place}`,
      (place: string) => `mv src/a.js ${place}`,
    ];

    it.each(PLACES)("leads to %s as without them", (place) => {
      for (const command of COMMANDS) {
        const line = command(place);
        const plain = inShell(line);
        expect(plain, line).toBeDefined();
        for (const form of FORMS_OF_BRACKETS) {
          expect(inShell(form(line)), form(line)).toBe(plain);
          expect(inProgram("bash", "-lc", form(line)), form(line)).toBe(plain);
        }
      }
    });

    it("asks as without them", async () => {
      for (const line of ["(grep -rhs WORD ..)", "(ls ..)", "(true; ls ~)", "(cp src/a.js /tmp)"])
        expect(await answerTo("shell", { command: line }), line).toBe("asks");
    });

    it("asks nothing for what stays in the folder", async () => {
      for (const line of [
        "(npm test)",
        "(cd src && ls)",
        "(ls src)",
        "((ls src))",
        "(ls src) | head -3",
        'echo "a)"',
        'cat "src/a (1).js"',
        "cat src/b\\)",
        '(cat "src/a (1).js")',
        "(cat src/b\\))",
        "(grep -rn ../x src)",
        "f() { ls src; }",
        "ls src/{a,b}.js",
        "git show 'stash@{0}'",
      ]) {
        expect(inShell(line), line).toBeUndefined();
        expect(await answerTo("shell", { command: line }), line).toBe("runs");
      }
    });

    it("keeps a bracket that belongs to the name", () => {
      expect(inShell('(cat "../a (1)")')).toBe("../a (1)");
      expect(inShell("(cat ../a\\))")).toBe("../a)");
      expect(inShell("(ls ..; ls src)")).toBe("..");
      expect(inShell("cat $(ls src/a.js ..)")).toBe("..");
      symlinkSync(path.join(top, "other"), path.join(root, "a}b"));
      for (const line of ["cat a}b", "(cat a}b)", "{ cat a}b; }"])
        expect(inShell(line), line).toMatch(/^a\}b -> /);
    });
  });
});
