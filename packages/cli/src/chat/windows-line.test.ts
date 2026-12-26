/** A command that is written as a line, on Windows: all of it runs, in the project's folder, or somebody is told. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLifecycleHookConfigWarner, runWorkspaceLifecycleHooks } from "./lifecycle-hooks.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { trustFolderAsItIs } from "./trusted-folder.test-helper.js";
import { asLine, inOneLineForCmd, isNoPlaceForLine } from "./windows-line.js";

const isWindows = process.platform === "win32";
const onWindows = (): void => void vi.spyOn(process, "platform", "get").mockReturnValue("win32");
let root: string;
let workspaceRoot: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-windows-line-")));
  workspaceRoot = path.join(root, "shop");
  mkdirSync(path.join(workspaceRoot, ".omega"), { recursive: true });
  env = { ...process.env, HOME: root, OMEGA_HOME: path.join(root, "home") };
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

// (R): a line that ends with 2 has refused, and nothing behind it takes that back.
it.each([
  ["one", "one"],
  ["one\ntwo", "one& (R)& two"],
  ["one\ntwo\nthree", "one& (R)& two& (R)& three"],
  ["one\r\n\r\n  two  \r\n", "one& (R)& two"],
  ["one &&\ntwo", "one && two"],
  ["one |\ntwo", "one | two"],
  ["one &\ntwo", "one & (R)& two"],
  ["one ^\ntwo", "one two"],
  ["one ^^\ntwo", "one ^^& (R)& two"],
  ["set A=1\none", "set A=1& (R)& one"],
  ["@echo off\nrem looks at the change\n:: twice\none\nREM\n", "@echo off& (R)& one"],
  ["rem nothing", "rem"],
  ["one\nif errorlevel 1 exit /b 2", "one& (R)& if errorlevel 1 exit /b 2"],
  ["one\ntwo %CLAUDE_PROJECT_DIR%\\a.js", "one& (R)& two %CLAUDE_PROJECT_DIR%\\a.js"],
  ["echo look for a set of keys\none", "echo look for a set of keys& (R)& one"],
  ["echo a^&\none", "echo a^&& (R)& one"],
  ["echo a^&&\none", "echo a^&& (R)& one"],
  ["one\ntwo & rem the last", "one& (R)& two & rem the last"],
])("the lines of %j are one line for cmd", (text, line) => {
  expect(inOneLineForCmd(text)).toEqual({
    line: line.replaceAll("(R)", "(if errorlevel 2 if not errorlevel 3 exit 2)"),
    whole: true,
  });
});

it.each([
  ["if not exist a exit /b 0\none", "if not exist a exit /b 0"],
  ["cd a & if exist b two\none", "cd a & if exist b two"],
  ["for %i in (1 2) do two\none", "for %i in (1 2) do two"],
  ["if exist a (\ntwo\n)\none", "if exist a ("],
  ["one\nif %errorlevel% neq 0 exit /b 2", "one"],
  ["one\necho %errorlevel:~0,1%", "one"],
  ["set F=a.js\nnode %F%", "set F=a.js"],
  ["set/a N=1\necho %N%", "set/a N=1"],
  ["call env.bat\nnode %CHECK%", "call env.bat"],
  ["env.cmd\nnode %CHECK%", "env.cmd"],
  ["one & rem looks\ntwo", "one & rem looks"],
  ["one & :: looks\ntwo", "one & :: looks"],
  ['echo "one\ntwo', 'echo "one'],
  ["one\ngoto end\ntwo\n:end", "one"],
])(
  "cmd would do something else with the lines of %j: only the first runs, as before",
  (text, line) => {
    expect(inOneLineForCmd(text)).toEqual({ line, whole: false });
  },
);

it("a folder on a network path is no place for a line, and the long form of a drive is one", () => {
  expect(isNoPlaceForLine("\\\\server.example\\share\\shop")).toBe(isWindows);
  onWindows();
  for (const folder of [
    "\\\\server.example\\share\\shop",
    "\\\\wsl$\\Ubuntu\\shop",
    "\\\\?\\UNC\\server.example\\share",
    "//server.example/share",
  ])
    expect([folder, isNoPlaceForLine(folder)]).toEqual([folder, true]);
  for (const folder of ["C:\\shop", "\\\\?\\C:\\shop"])
    expect([folder, isNoPlaceForLine(folder)]).toEqual([folder, false]);
  expect(asLine("x", {}, "\\\\?\\C:\\shop")).toMatchObject({ cwd: "C:\\shop" });
});

const said: string[] = [];
const beforeStep = (hooks: Record<string, unknown>) => {
  said.splice(0);
  writeFileSync(path.join(workspaceRoot, ".omega", "hooks.json"), JSON.stringify({ hooks }));
  trustFolderAsItIs({ workspaceRoot, env });
  return runWorkspaceLifecycleHooks({
    workspaceRoot,
    event: "PreToolUse",
    toolName: "file_write",
    env,
    onAudit: createLifecycleHookConfigWarner((line) => said.push(line)),
  });
};

describe("a hook of the project that did not run", () => {
  it.each([
    ["a program that is nowhere", { command: ["no-such-program-anywhere"] }],
    ["a line whose program is nowhere", { command: "no-such-program-anywhere --now" }],
  ])("is said, and the step goes on as before: %s", async (_name, hook) => {
    expect((await beforeStep({ PreToolUse: [hook] })).blocked).toBe(false);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(
      /^A hook of this project \(\.omega\/hooks\.json\) did not run, and the step went on without it: .*no-such-program-anywhere/u,
    );
  });

  it("one that ran and ended with an error is not", async () => {
    await beforeStep({ PreToolUse: [{ command: [process.execPath, "-e", "process.exit(1)"] }] });
    expect(said).toEqual([]);
  });
});

describe("the folder of the project under the name that other tools have for it", () => {
  const script =
    'require("node:fs").writeFileSync(require("node:path").join(__dirname, "ran"), process.env.CLAUDE_PROJECT_DIR ?? "")';
  it("a script behind it runs", async () => {
    writeFileSync(path.join(workspaceRoot, "check.cjs"), script);
    const line = isWindows
      ? `"${process.execPath}" "%CLAUDE_PROJECT_DIR%\\check.cjs"`
      : `"${process.execPath}" "$CLAUDE_PROJECT_DIR"/check.cjs`;
    await beforeStep({ PreToolUse: [{ command: line }] });
    expect(readFileSync(path.join(workspaceRoot, "ran"), "utf8")).toBe(workspaceRoot);
  });

  it.runIf(!isWindows)(
    "in a folder that nobody trusts it is not set, so a company's hook starts no script of the project by it",
    async () => {
      writeFileSync(path.join(workspaceRoot, "check.cjs"), script);
      mkdirSync(path.join(root, "company"));
      writeFileSync(
        path.join(root, "company", "settings.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [{ command: `"${process.execPath}" "$CLAUDE_PROJECT_DIR"/check.cjs` }],
          },
        }),
      );
      setManagedSettingsSystemPathForTests(path.join(root, "company", "settings.json"));
      recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "t", env });
      await runWorkspaceLifecycleHooks({
        workspaceRoot,
        event: "PreToolUse",
        toolName: "file_write",
        env,
      });
      expect(existsSync(path.join(workspaceRoot, "ran"))).toBe(false);
    },
  );
});

describe.runIf(isWindows)("on Windows", () => {
  it.each([
    ["node c2.js\nnode c0.js", true],
    ["node c2.js &\nnode c0.js", true],
    ["bad.cmd\nnode c0.js", true],
    ["node c2.js\nif errorlevel 1 exit /b 1", true],
    ["node c0.js\nnode c2.js\nnode c0.js", true],
    ["node c3.js\nif errorlevel 1 exit /b 2", true],
    ["node c1.js\nnode c0.js", false],
    ["node c3.js\nnode c0.js", false],
  ])(
    "a line that ends with 2 refuses, whatever stands behind it: %j, %s",
    async (command, refuses) => {
      for (const code of [0, 1, 2, 3])
        writeFileSync(path.join(workspaceRoot, `c${code}.js`), `process.exit(${code})`);
      writeFileSync(path.join(workspaceRoot, "bad.cmd"), "@exit /b 2\r\n");
      expect((await beforeStep({ PreToolUse: [{ command }] })).blocked).toBe(refuses);
    },
  );

  it("lines that only a script can do: the first runs, and that is said", async () => {
    const ran = await beforeStep({
      PreToolUse: [{ command: "echo x> first.txt\r\nif %errorlevel% equ 0 echo y> second.txt" }],
    });
    expect([
      existsSync(path.join(workspaceRoot, "first.txt")),
      existsSync(path.join(workspaceRoot, "second.txt")),
      ran.blocked,
    ]).toEqual([true, false, false]);
    expect(said).toEqual([
      expect.stringMatching(
        /^Of a hook of this project \(\.omega\/hooks\.json\) only the first line ran: echo x> first\.txt /u,
      ),
    ]);
  });

  it("a comment before the check does not hide it", async () => {
    expect(
      (await beforeStep({ PreToolUse: [{ command: "rem looks at the change\nexit 2" }] })).blocked,
    ).toBe(true);
    expect(said).toEqual([]);
  });

  it("every line of a hook runs, and the last one can refuse", async () => {
    const ran = await beforeStep({
      PreToolUse: [{ command: "echo x> first.txt\r\necho y> second.txt\r\nexit 2" }],
    });
    expect([
      existsSync(path.join(workspaceRoot, "first.txt")),
      existsSync(path.join(workspaceRoot, "second.txt")),
      ran.blocked,
    ]).toEqual([true, true, true]);
  });

  it("on a network path a line does not run in the folder of Windows, and that is said; a list runs", async () => {
    const drive = /^([a-z]):\\(.*)$/iu.exec(workspaceRoot)!;
    const local = workspaceRoot;
    workspaceRoot = `\\\\localhost\\${drive[1]}$\\${drive[2]}`;
    if (!existsSync(workspaceRoot)) return; // the share of the drive is closed here
    expect((await beforeStep({ PreToolUse: [{ command: "echo x> ran.txt" }] })).blocked).toBe(
      false,
    );
    expect(said.join()).toContain("on Windows a line cannot run in a folder on a network path");
    expect(existsSync(path.join(local, "ran.txt"))).toBe(false);
    expect(
      (await beforeStep({ PreToolUse: [{ command: [process.execPath, "-e", "process.exit(2)"] }] }))
        .blocked,
    ).toBe(true);
  });

  it("a hook that takes too long ends with all that it started", { timeout: 20_000 }, async () => {
    const node = `"${process.execPath}"`;
    writeFileSync(
      path.join(workspaceRoot, "long.cjs"),
      'setTimeout(() => require("node:fs").writeFileSync("late.txt", ""), 4000)',
    );
    await beforeStep({ PreToolUse: [{ command: `${node} long.cjs`, timeoutMs: 1_000 }] });
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect(existsSync(path.join(workspaceRoot, "late.txt"))).toBe(false);
  });
});
