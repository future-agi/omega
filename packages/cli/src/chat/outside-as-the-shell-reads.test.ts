/** A line that leads out of the open folder asks, also when only its shell makes the place of it. What stays inside does not. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { createWebApprovalHandler } from "../web-approval-gate.js";
import {
  makeChatApproveTool,
  outsideAsTheShellReads,
  outsideWorkspacePathForWorkspace,
} from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { placesTheShellMakes } from "./outside-as-the-shell-reads.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

const top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-outside-")));
const root = path.join(top, "project");
for (const folder of ["src", "deep/er", "tools"])
  mkdirSync(path.join(root, folder), { recursive: true });
mkdirSync(path.join(top, "beside"));
for (const file of [
  "a.txt",
  "b.txt",
  "src/a.ts",
  "src/b.ts",
  "deep/er/c.txt",
  "../beside/x",
  "../beside/x.sh",
  "../beside/tool.exe",
])
  writeFileSync(path.join(root, file), "1\n");
const kind = process.platform === "win32" ? "junction" : "dir";
symlinkSync(path.join(top, "beside"), path.join(root, "link"), kind);
symlinkSync(path.join(top, "beside"), path.join(root, "deep", "er", "link"), kind);
symlinkSync(path.join(top, "beside", "new.txt"), path.join(root, "deep", "not-yet"));
mkdirSync(path.join(root, ".venv", "bin"), { recursive: true });
if (process.platform !== "win32")
  symlinkSync("/usr/bin/env", path.join(root, ".venv", "bin", "python"));
afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 5 }));

const request = (command: string): ToolApprovalRequest =>
  asBuiltInCall({
    id: "a",
    callId: "c",
    toolName: "shell" as ToolApprovalRequest["toolName"],
    arguments: { command },
    reason: "test",
  });
const asRead = (line: string) =>
  outsideAsTheShellReads({ command: "bash", args: ["-c", line] }, root);
const asWritten = (line: string) => outsideWorkspacePathForWorkspace(request(line), root);

const LEADS_OUT = [
  'cat "$PWD/../beside/x"',
  'cat "${PWD}/link/x"',
  "cat {a.txt,../beside/x}",
  "cat {a.txt,link/x}",
  "cat ~+/../beside/x",
  "cat deep/*/link/x",
  "cat l*k/x",
  "cat .?/beside/x",
  "cat .[.]/beside/x",
  "cat ${PWD%/*}/beside/x",
  "cat $'\\x2e\\x2e/beside/x'",
  "D=$PWD/..; cat $D/beside/x",
  "for f in link/*; do cat $f; done",
  'ls "$PWD/.."',
  "cd src && ../../beside/x.sh",
  "cd . && ../beside/x.sh",
  '"$PWD/../beside/bin/run" a',
  "cd src/.. && ../beside/x.sh",
  "(cd src); ../beside/x.sh",
  'grep ../beside/x a.txt; cat "$PWD/../beside/x"',
  "awk '../beside/x' a.txt; cat {a.txt,../beside/x}",
  "cat \"$PWD/../beside/x\" <<'EOF'\n../beside/x\nEOF",
  "docker run -v $PWD/..:/work alpine",
  "docker run -v $PWD/link:/work alpine",
  `echo "see ${top.replaceAll("\\", "/")}/beside/new here"; node a.js "$PWD/../beside/new"`,
  'node "$PWD/../beside/node_modules/.bin/node"',
  ...["ls", "find", "du -s", "stat", "grep -rhs WORD", "tar cf a.tar", "cp a.txt"]
    .flatMap((command) =>
      [
        ".?",
        ".[.]",
        ".[!a]",
        "./.?",
        ".*",
        "{..,src}",
        "{src,{a.txt,..}}",
        "..{,}",
        ".{,.}",
        "$'..'",
        "$'\\x2e'.",
        "${PWD%/*}",
        "src/.?/.?",
        "$PWD/.?",
        "link/.?",
        "*/.?/.?",
        "de*/.?/.?",
      ].map((place) => `${command} ${place}`),
    )
    .filter((line) => !/^(?:ls|find|du -s|stat) \.\*$/.test(line)),
  "(ls .?)",
  "env ls .?",
  "test -d {..,src}",
  "ls link/*",
  "echo {..,src}/*",
  "for f in {..,src}/*; do echo $f; done",
  "for d in .?; do ls $d; done",
  "for d in src/.?; do ls $d/..; done",
  "X=.; ls $X$X",
  "(cd deep && echo x > not-yet)",
  ...(process.platform === "win32" ? ["cd . && ../beside/tool"] : []),
];
const STAYS_INSIDE = [
  'cat "$PWD/src/a.ts"',
  "cat {a.txt,b.txt}",
  "cat src/../a.txt",
  "wc -l src/*.ts",
  'cd src && cat "$PWD/../a.txt"',
  "cd src && ../tools/run.sh",
  "(cd src && ../tools/run.sh)",
  "docker run --rm -v $PWD:/app node:22 npm test",
  "npm --prefix $PWD test",
  "prettier --check '**/*.{js,ts}'",
  "awk 'BEGIN{FS=\"/\"} {print $NF}' a.txt",
  "awk -F/ '{print $2}' a.txt",
  "sed -n '/start/,/end/p' a.txt",
  "grep -E '^/(a|b)' a.txt",
  "PATH=$PWD/node_modules/.bin:$PATH tsc",
  'PATH="$PATH:$PWD/node_modules/.bin" tsc',
  "grep -rn '\\.\\./src' src/*",
  "echo ${PWD##*/}",
  "pnpm --filter '...{packages/**}' build",
  "ls *.txt > /dev/null 2>&1",
  "/usr/bin/env node -v",
  "awk '$1==\"/x\"' a.txt",
  "ls src/*.ts",
  "ls {src,deep}",
  "ls -d .[!.]* .??* .e*",
  "ls src/.?",
  "ls -a src/.*",
  "ls -d .*",
  "ls -la .* | head -20",
  "du -sh .* | sort -h | tail -5",
  "ls -d .?*",
  "ls *",
  "ls -d */",
  "du -sh deep/er/*",
  "ls **/*",
  "echo deep/*/*",
  "find . -name '.?'",
  "find src -name '*.ts' -not -path '*/.*'",
  "grep -rn '.?x' src",
  "grep -rn .?x src",
  "echo *",
  "echo .?",
  "echo {..,src}",
  "for f in *; do echo $f; done",
  "for f in src/*.ts; do wc -l $f; done",
  "ls | grep -v '^\\.\\.$'",
];

describe("a place that only the shell makes", () => {
  it.each(LEADS_OUT)("leads out: %s", async (line) => {
    expect(await asRead(line)).toContain(top);
  });

  it.each(STAYS_INSIDE)("stays inside: %s", async (line) => {
    expect(await asRead(line)).toBeUndefined();
  });

  it("counts as outside when there are too many to look at each", async () => {
    const names = Array.from({ length: 25_000 }, (_, index) => `n${index}`).join(" ");
    expect(await asRead(`ls ${names} {..,src}`)).toBeDefined();
    expect(await asRead(`ls ${names.slice(0, 50_000)} {deep,src}`)).toBeUndefined();
  }, 60_000);

  it("may lie in a folder of the system, and an option may name one", async () => {
    expect(await asRead("cat {a.txt,/opt/tools/notes.txt}")).toBeDefined();
    expect(await asRead("ls $'/'")).toBeDefined();
    expect(await asRead("cd src && ls .?/.?")).toBeDefined();
    expect(await asRead("gcc -I/opt/homebrew/include src/*.c")).toBeUndefined();
    expect(await asRead("(/usr/bin/env node -v) | head -1; ls *.txt")).toBeUndefined();
  });

  it("is looked for only where a shell reads one line", async () => {
    expect(await outsideAsTheShellReads(undefined, root)).toBeUndefined();
    expect(
      await outsideAsTheShellReads({ command: "cat", args: [LEADS_OUT[0]!] }, root),
    ).toBeUndefined();
    expect(
      await outsideAsTheShellReads({ command: "bash", args: ["-c", LEADS_OUT[0]!] }, undefined),
    ).toBeUndefined();
  });
});

describe("a program by its path", () => {
  it.each([
    "../beside/x.sh",
    "./link/x.sh a",
    "link/x.sh",
    "ls && ../beside/x.sh",
    "/srv/tools/x",
    "/srv/x/bin/run",
  ])("outside the folder: %s", (line) => {
    expect(asWritten(line)).toBeDefined();
  });

  it.each([
    "./tools/run.sh",
    "src/../tools/run.sh",
    "cd src && ../tools/run.sh",
    "(cd src && ../tools/run.sh)",
    "/usr/bin/env node -v",
    "/opt/homebrew/bin/node -v",
    "~/.cargo/bin/cargo build",
    "ls",
    "../node_modules/.bin/tsc -p .",
    "~/.pyenv/shims/python a.py",
    "~/flutter/bin/flutter test",
    "/opt/google/chrome/chrome --version",
    "go test ./...",
    ...(process.platform === "win32"
      ? []
      : [".venv/bin/python a.py", "./.venv/bin/python -m pytest"]),
  ])("in the folder, or installed: %s", (line) => {
    expect(asWritten(line)).toBeUndefined();
  });
});

it("a `..` goes up from the folder behind a link", () => {
  expect(asWritten("cat link/../beside/x")).toBeDefined();
  expect(asWritten("cat src/../deep/../a.txt")).toBeUndefined();
});

it("something new behind a link lies outside as well", () => {
  expect(asWritten("mkdir link/new")).toBeDefined();
  expect(asWritten("npm --prefix link/a/b init")).toBeDefined();
  expect(asWritten("mkdir -p src/new/one")).toBeUndefined();
});

it("a path of ten thousand folders is looked at like any other", async () => {
  const deep = `${"ab/".repeat(10_000)}x`;
  expect(asWritten(`cat ${deep}`)).toBeUndefined();
  expect(asWritten(`cat link/${deep}`)).toBeDefined();
  expect(await asRead(`cat {a.txt,${deep}}`)).toBeUndefined();
});

describe("an option and its path in one word", () => {
  it.each([
    "make -C../beside",
    "awk -f../beside/x a.txt",
    "tar -C../beside -cf o.tar x",
    "tar -C/srv/data -cf o.tar x",
    "perl -I../beside a.pl",
    "cp -t../beside a.txt",
    "patch -i../beside/x",
    "ruby -r../beside/x a.rb",
    "tar -Clink -cf o.tar x",
    "awk -flink/x a.txt",
  ])("leads out: %s", (line) => {
    expect(asWritten(line)).toBeDefined();
  });

  it.each([
    "make -Csrc",
    "awk -F/ '{print $2}' a.txt",
    "cut -d/ -f2 a.txt",
    "gcc -I/usr/include -L/opt/homebrew/lib a.c",
    "sort -t/ -k2 a.txt",
    "ls -la",
  ])("stays inside: %s", (line) => {
    expect(asWritten(line)).toBeUndefined();
  });
});

it.each([
  "~/.cargo/bin/cargo build",
  '"$HOME/.local/bin/uv" run pytest',
  "~/.nvm/versions/node/v22.18.0/bin/node a.js",
  "sqlite3 a.db \"select * from t where p like '/x/%'\"",
])("an installed program, or a piece of a text, is no news for either look: %s", async (line) => {
  expect(asWritten(line)).toBeUndefined();
  expect(await asRead(line)).toBeUndefined();
});

it("a folder called bin beside the project is not the home folder's", () => {
  expect(asWritten("../beside/bin/run a")).toBeDefined();
});

describe("a folder that a line puts into PATH", () => {
  const isFound = async (line: string) => (asWritten(line) ?? (await asRead(line))) !== undefined;
  it.each([
    "PATH=$PATH:../beside x.sh",
    "PATH=../beside:$PATH x.sh",
    "PATH=/usr/bin:../beside:/bin x.sh",
    "PATH=${PATH}:../beside x.sh",
    'PATH="$PATH:../beside" x.sh',
    "PATH+=:../beside x.sh",
    "export PATH=$PATH:../beside; x.sh",
    'export PATH="$PATH:$PWD/../beside" && x.sh',
    "env PATH=$PATH:../beside x.sh",
    "PATH=$PATH:$PWD/../beside x.sh",
    "PATH=$PATH:${PWD%/*}/beside x.sh",
    "D=..; PATH=$PATH:$D/beside x.sh",
    "PATH=$PATH:link x.sh",
    "PATH=$PATH:/x x.sh",
    "PATH=$PATH:.. ls",
    "(PATH=$PATH:../beside x.sh)",
    "if true; then PATH=$PATH:../beside x.sh; fi",
  ])("outside: %s", async (line) => {
    expect(await isFound(line)).toBe(true);
  });

  it.each([
    "export PATH=$PATH:./node_modules/.bin && npm test",
    "PATH=$PATH:$PWD/node_modules/.bin tsc",
    'PATH="$PWD/node_modules/.bin:$PATH" tsc',
    "PATH=.:$PATH git status",
    "PATH=$PATH:tools run.sh",
    "PATH=$PATH:../node_modules/.bin tsc",
    "PATH=$PATH git status",
    "echo $PATH",
    'echo "PATH=$PATH"',
    ...(process.platform === "win32"
      ? []
      : [
          "export PATH=$PATH:/usr/local/go/bin; go version",
          "export PATH=$PATH:$HOME/.local/bin && uv run pytest",
          "PATH=$PATH:~/.cargo/bin cargo build",
        ]),
  ])("in the folder, or for installed programs: %s", async (line) => {
    expect(await isFound(line)).toBe(false);
  });
});

describe("who is asked", () => {
  /** What the chat does in a folder that is trusted, with a person who says no. */
  async function inChat(line: string, opened = root): Promise<string> {
    let asked = 0;
    const confirm = async (): Promise<boolean> => {
      asked += 1;
      return false;
    };
    // Without isolation, as on Windows: a line that only reads runs in a trusted folder.
    const sandbox = new LocalSandbox(chatSandboxPolicy(opened));
    Object.defineProperty(sandbox, "describeConfinement", {
      value: () => ({ shell: { writeConfinement: "unenforced" } }),
    });
    const approve = makeChatApproveTool(
      { env: {}, stdout: { write: () => true }, confirm },
      true,
      sandbox,
      false,
      () => [],
      undefined,
      true,
      () => "default",
      () => [],
      () => true,
    );
    const { approved } = await approve(request(line));
    return asked > 0 ? "asks" : approved ? "runs" : "refused";
  }

  it("the chat asks a person, and only about what leads out", async () => {
    expect(await inChat('cat "$PWD/../beside/x"')).toBe("asks");
    expect(await inChat("cat {a.txt,b.txt}")).toBe("runs");
  });

  it.runIf(process.platform === "win32")(
    "the short name of the folder makes no difference",
    async () => {
      const ask = `for %I in ("${root}") do @echo %~sI`;
      const asItStands = { encoding: "utf8", windowsVerbatimArguments: true } as const;
      const short = execFileSync("cmd.exe", ["/d", "/s", "/c", ask], asItStands).trim();
      for (const line of [
        "cd src && ls",
        "echo $PWD",
        "cat {a.txt,b.txt}",
        "PATH=.:$PATH git status",
      ])
        expect([line, await inChat(line, short)]).toEqual([line, await inChat(line)]);
      for (const line of [
        'cat "$PWD/../beside/x"',
        "cat {a.txt,link/x}",
        "cat {a.txt,../beside/x}",
      ])
        expect([line, await inChat(line, short)]).toEqual([line, "asks"]);
    },
  );

  it.runIf(process.platform === "win32")(
    "the folders of $PATH are no news when the open folder lies on another disk than Omega was started from",
    async () => {
      const folder = "Q:\\shop";
      const here = path.parse(process.cwd()).root;
      const env = {
        PATH: `C:\\Windows;C:\\Program Files\\Git\\bin;D:\\tools\\node;Q:\\bin;${here}tools\\x`,
        HOME: "C:\\Users\\alice",
      };
      const outside = async (line: string): Promise<string[]> => {
        const words = line.split(" ");
        const argv = ["bash", "-lc", line];
        const places = await placesTheShellMakes({
          argv,
          words,
          written: [],
          root: folder,
          cwd: folder,
          env,
        });
        return [...places].filter((place) => !place.startsWith(folder));
      };
      expect(await outside("PATH=.:$PATH git status")).toEqual([]);
      // A real place on the disk of Omega that only has the name of one of them.
      const drive = here.slice(0, 2);
      expect(await outside(`X=${drive}; cp -r "$X/bin" .`)).toEqual([`${here}bin`]);
    },
  );

  it("omega web refuses, because nobody can be asked there", async () => {
    const decide = createWebApprovalHandler({
      trustAllowsAutoApprovals: () => true,
      workspaceRoot: root,
    });
    expect(await decide(request('cat "$PWD/../beside/x"'))).toMatchObject({ approved: false });
    expect(await decide(request("cat {a.txt,b.txt}"))).toMatchObject({ approved: true });
  });
});
