/** A line that looks harmless and, by a variable, starts something it does not show is never low risk. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import {
  classifyHardenedCommandRisk,
  rateAskedLine,
  rateConfinedLine,
  rateUnattendedLine,
} from "./sandbox-command-risk.js";
import { SHELL_BUILTIN } from "./shell-line-code-variables.js";
import { writesOutItsPrograms } from "./shell-line-written-out.js";

const unasked = (command: string) => classifyHardenedCommandRisk({ command });
const risk = (command: string) => rateAskedLine(() => unasked(command));
const isRaised = (command: string) => {
  expect(risk(command).level).toBe("high");
  expect(risk(command).factors).toContain("env_command_injection");
};
const isNotRaised = (command: string) =>
  expect(risk(command)).toEqual({ level: "low", factors: [] });

describe("PATH before a program that runs none of the folder's code by itself", () => {
  it.each([
    "PATH=./x:$PATH git status",
    "PATH=.:$PATH ls",
    "PATH= git status",
    'PATH=":/usr/bin" git status',
    "PATH=$PATH: git status",
    "PATH+=:. git status",
    "PATH=node_modules/.bin:$PATH git status",
    "PATH=$PWD/bin:$PATH git status",
    "PATH=$HOME/bin:$PATH git status",
    "PATH=/tmp:$PATH git status",
    "PATH='$PATH:/usr/bin' git status",
    "PATH=. /usr/bin/git status",
    "PATH=. env",
    "env PATH=. git status",
    "env -i -u A PATH=. git status",
    "env -S 'PATH=. git status'",
    "nice -n 5 env FOO=1 PATH=. git status",
    "PATH=. timeout -s KILL 5 git status",
    "find . -name x -exec env PATH=. git status {} +",
    "export PATH=.; git status",
    "export FOO=1 'PATH=.' && git status",
    "PATH=.; git status",
    "PATH=. npm test && PATH=. git status",
    "export PATH=bin:$PATH; git status; npm test",
    "export PATH=bin:$PATH; npm --version && git status",
    "export PATH=bin:$PATH; true && git status",
    "export PATH=bin:$PATH && false && npm test; git status",
    "export PATH=bin:$PATH && npm test --help; git status",
    "export PATH=bin:$PATH; false && npm test; git status",
    "export PATH=bin:$PATH; true || npm test; git status",
    "export PATH=bin:$PATH; npm test; export PATH=lib:$PATH; git status",
    "export PATH=bin:$PATH; npm test && export PATH=lib:$PATH && git status",
    "export PATH=bin:$PATH; npm test; cd /tmp/x; git status",
    "export PATH=bin:$PATH; npm test; cd -- /tmp/x; git status",
    "export PATH=bin:$PATH; npm test; cd -P /tmp/x; git status",
    "export PATH=bin:$PATH; npm test; cd -; git status",
    "export PATH=bin:$PATH; npm test; command cd /tmp/x; git status",
    "export PATH=bin:$PATH; npm test; builtin cd /tmp/x; git status",
    "export PATH=bin:$PATH; npm test; eval 'cd /tmp/x'; git status",
    "export PATH=/tmp/x:$PATH; npm test && git status",
    "export PATH=../x:$PATH; npm test && git status",
    "export PATH=bin/../../x:$PATH; npm test && git status",
    "export PATH=bin:$PATH HOME=x; npm test && git status",
    "(PATH=.; git status)",
    "{ PATH=.; git status; }",
    "if true; then PATH=.; fi; git status",
    "while git status; do PATH=.; done",
    "f() { PATH=.; }; f; git status",
    "f() { git status; }; PATH=. f",
    "git status & PATH=. git status",
    "! PATH=. git status",
    "echo $(PATH=. git status)",
    "PATH=.; echo $(git status)",
    "for PATH in .; do git status; done",
    "read -r PATH < x; git status",
    "printf -v PATH .; git status",
    "mapfile PATH < x; git status",
    "declare -n p=PATH; p=.; git status",
    "unset PATH; git status",
    "bash -c 'PATH=. git status'",
    "PATH=. bash -c 'git status'",
    "sh -ec 'export PATH=.; git status'",
    "eval 'PATH=. git status'",
    "eval 'PATH=.'; git status",
    "PATH=. npm test; git status",
  ])("is raised by %s", isRaised);

  it.each([
    "PATH=/usr/bin:/bin git status",
    "PATH=/usr/local/bin:$PATH git status",
    'PATH="$PATH:/usr/sbin" git status',
    "PATH=/opt/homebrew/bin:/opt/homebrew/sbin:${PATH} git status",
    "PATH+=:/snap/bin; git status",
    "PATH=$PATH:/snap/bin; export PATH; git status",
    "export PATH=.; command -v git",
    "PATH=.:$PATH; echo done",
    "PATH=$HOME/.local/bin:$PATH npm test",
    "PATH=/opt/node/bin:$PATH npm test",
    "PATH=$PATH:bin npm test",
    "echo PATH=.",
    "grep 'PATH=' x",
    "git log --grep='PATH=.'",
  ])("is not raised by %s", isNotRaised);
});

describe("another variable before a program that looks up in it what to start", () => {
  it.each([
    "HOME=x git status",
    "export HOME=x; git status",
    "XDG_CONFIG_HOME=x git status",
    "SHELL=./x man ls",
    "LESS=+!x git log",
    "LESSKEYIN=x git log",
    "MANOPT=-Px man ls",
    "BROWSER=./x gh browse",
    "AWS_PAGER=./x aws s3 ls",
    "GCONV_PATH=. ls",
    "git status && GIT_PAGER=./x git log",
    "git status && PYTHONPATH=. aws s3 ls",
    "HOME=x /usr/bin/git log",
    "HOME=x /opt/homebrew/bin/git log",
    "git status; LD_LIBRARY_PATH=. ls",
  ])("is raised by %s", isRaised);

  it.each([
    "HOME=x ls",
    "export HOME=x; ls",
    "SHELL=/bin/bash git log",
    "LESS=FRX git log",
    "LESS='-F -R -X' git log",
    "SHELL=/opt/homebrew/bin/fish git log",
    "BROWSER=firefox gh browse",
    "cd . && PERL5LIB=. git status",
    "git status && GIT_PAGER=cat git log",
    "git status && GIT_EDITOR=true git status",
    "cd . && EDITOR=vim git status",
    "LANG=C NO_COLOR=1 CI=1 git status",
    "while IFS= read -r line; do :; done < x",
    "for f in *.js; do git log $f; done",
  ])("is not raised by %s", isNotRaised);
});

describe("a program that runs the folder's code anyway", () => {
  it.each([
    "PATH=node_modules/.bin:$PATH eslint .",
    "HOME=x npm test",
    "SHELL=./x npm test",
    "BROWSER=./x npm start",
    "NODE_PATH=src node app.js",
    "npm_config_userconfig=x npm ls",
    "PYTHONUSERBASE=x python3 app.py",
    "cd api && PYTHONPATH=. python3 -m pytest",
    "cd . && NODE_OPTIONS=--max-old-space-size=8192 npm run build",
    "HOME=x make",
    "HOME=x ./x",
    "PATH=./web/node_modules/.bin:$PATH npm test",
  ])("is rated as without this check: %s", isNotRaised);

  it.each([
    "export PATH=.:$PATH; npm test",
    "export PATH=.:$PATH && npm test && git status",
    "PATH=.:$PATH npm test",
    "PATH=:$PATH npm test",
    "PATH=$PWD/bin:$PATH npm test",
    "PATH=node_modules/.bin:bin:$PATH eslint .",
    "PATH=/usr/bin:bin:$PATH npm test",
    "env PATH=bin:$PATH make",
    "PATH=bin:$PATH; node app.js",
    "export PATH=bin:$PATH; timeout 60 npm test; cd web && ls",
    "export PATH=bin:$PATH && npm test; git status",
    "PATH=bin:$PATH bash -c 'make && git status'",
    "PATH=bin:$PATH some-tool --flag",
    "unset PATH; npm test",
  ])("is raised when its own name may be a file of the project: %s", isRaised);
});

describe("PATH set by a command, with a folder in front", () => {
  // classifyOmegaCommandRisk asks about these whatever the folder is: the setting stays for the rest of the line.
  it.each([
    "env PATH=/usr/local/sbin:$PATH git status",
    "export PATH=node_modules/.bin:$PATH; timeout 60 eslint .",
    "export PATH=node_modules/.bin:$PATH; tsc --noEmit && git diff --stat",
    "export PATH=$PWD/node_modules/.bin:$PATH && eslint . && git status",
    "export PATH=node_modules/.bin:$PATH; npm test 2>&1 | tail -20; git status",
  ])("is raised by %s", isRaised);
});

describe("a sandbox that asks about risky commands", () => {
  let root: string;
  let sandbox: LocalSandbox;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-code-variables-"));
    writeFileSync(path.join(root, "x"), "text\n");
    writeFileSync(path.join(root, "app.js"), "console.log(2);\n");
    sandbox = new LocalSandbox({ mode: "local", root, commandApproval: {} });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const run = (line: string) => sandbox.run({ command: "bash", args: ["-c", line] });
  it.each([
    "HOME=x git --version",
    "cd . && HOME=. git --version",
    "PATH=.:$PATH ls",
    "PATH=.:$PATH node app.js",
    "export PATH=./bin:$PATH && ls",
    "env PATH=./bin:$PATH ls",
    'export PATH="$PWD/node_modules/.bin:$PATH" && ls',
  ])("starts %s, for nobody can be asked", async (line) => {
    expect((await run(line)).exitCode).toBe(0);
    const inspected = await sandbox.inspectCommand({ command: "bash", args: ["-c", line] });
    expect(inspected.refusal).toBeUndefined();
  });
  it("does not start a line that is refused for another reason", () =>
    expect(run("export LD_PRELOAD=./x.so; ls")).rejects.toThrow("requires_approval"));
  it("runs a line whose variables change nothing, and one whose program runs the folder's code", async () => {
    expect((await run("HOME=x NO_COLOR=1 ls")).stdout).toContain("x");
    expect((await run("HOME=. node app.js")).stdout).toContain("2");
  });
});

describe("a line nobody can be asked about", () => {
  it("is not raised by a variable that decides what starts", () => {
    for (const line of [
      "PATH=.:$PATH ls",
      "export PATH=./bin:$PATH && ls",
      "env PATH=./bin:$PATH make",
      "HOME=x git log",
    ])
      expect(unasked(line), line).toEqual({ level: "low", factors: [] });
  });
  it("is raised by everything else, also after a line somebody can be asked about", () => {
    expect(() =>
      rateAskedLine(() => {
        throw new Error("x");
      }),
    ).toThrow("x");
    expect(unasked("PATH=.:$PATH ls").level).toBe("low");
    expect(unasked("LD_PRELOAD=./x.so ls").factors).toContain("env_command_injection");
  });
});

describe("a line rated as one that runs in a kernel sandbox", () => {
  const rated = (command: string) => rateConfinedLine(() => risk(command));
  it("is not raised by a variable that decides what starts", () => {
    for (const line of ["PATH=.:$PATH ls", "env PATH=./bin:$PATH make", "HOME=x git log"])
      expect(rated(line), line).toEqual({ level: "low", factors: [] });
  });
  it("is raised by everything else, and the next line is rated as always", () => {
    expect(rated("LD_PRELOAD=./x.so ls").factors).toContain("env_command_injection");
    expect(() =>
      rateConfinedLine(() => {
        throw new Error("x");
      }),
    ).toThrow("x");
    isRaised("PATH=.:$PATH ls");
  });
});

describe("a line that nobody can be asked about", () => {
  const unattended = (command: string) => rateUnattendedLine(() => unasked(command));
  const settings = [
    "PATH=./node_modules/.bin:$PATH",
    "PATH=$PWD/node_modules/.bin:$PATH",
    "PATH=./bin:$PATH",
    'PATH="$PWD/bin:$PATH"',
    "PATH=/usr/local/sbin:$PATH",
    "PATH=$PATH:bin",
    "HOME=.",
  ];
  const programs = ["eslint src", "npm test", "tsc --noEmit", "node app.js", "git status", "ls"];

  it.each(settings)("is rated alike with %s before a command and set first", (setting) => {
    for (const program of programs) {
      const inline = unattended(`${setting} ${program}`);
      expect(inline).toEqual(risk(`${setting} ${program}`));
      expect(unattended(`export ${setting} && ${program}`), program).toEqual(inline);
      expect(unattended(`export ${setting}; ${program}`), program).toEqual(inline);
      expect(unattended(`${setting}; ${program}`), program).toEqual(inline);
    }
  });

  it("still runs the project's installed tools, and is raised where a name may be another file", () => {
    for (const line of ["eslint src", "npm test", "tsc --noEmit"])
      expect(unattended(`export PATH=./node_modules/.bin:$PATH && ${line}`).level).toBe("low");
    for (const line of ["git status", "npm test", "ls"])
      expect(unattended(`export PATH=./bin:$PATH && ${line}`).level).toBe("high");
  });

  const T = "PATH=./node_modules/.bin:$PATH";
  it.each([
    // The setting is not written as `export PATH=…`.
    'KV="PATH=./bin:$PATH"; env "$KV" git status',
    `KV="${T}"; export "$KV"; eslint src`,
    `KV="${T}"; declare -x "$KV"; eslint src`,
    `for s in "${T}"; do export "$s"; done; eslint src`,
    `c='${T} eslint src'; eval "$c"`,
    `c='export ${T}'; eval "$c"; eslint src`,
    `. <(echo 'export ${T}'); eslint src`,
    `trap '${T} eslint src' EXIT`,
    `env ${T} eslint src`,
    'D="./bin:$PATH"; export PATH="$D"; npm test',
    'read D; export PATH="$D:$PATH"; npm test',
    'export PATH="${D:-./bin}:$PATH"; npm test',
    'export PATH="$(echo ./bin):$PATH"; npm test',
    "set -- ./bin; export PATH=$1:$PATH; npm test",
    // A program is not written out.
    `c=git; export ${T}; $c status`,
    `export ${T}; "\${NOPE:-git}" status`,
    `export ${T}; for c in "git status"; do $c; done`,
    `trap 'git status' EXIT; export ${T}`,
    `f() { "$@"; }; export ${T}; f git status`,
    `export ${T}; bash <<< 'git status'`,
    `export ${T}; echo 'git status' | sh`,
    `export ${T}; echo status | xargs git`,
    `export ${T}; echo $($c status)`,
    `export ${T}; timeout 5 $c status`,
    `alias g=git; export ${T}; g status`,
    `export ${T}; hash -p ./bin/tsc tsc; tsc`,
    "hash -p ./bin/git git; git status",
  ])("is rated as with a question where the line does not show what it starts: %s", (line) => {
    expect(unattended(line).level).toBe("high");
    expect(unattended(line)).toEqual(risk(line));
  });

  it.each([
    `export ${T} && eslint src`,
    `export ${T}; npm test 2>&1 | tail -20`,
    "export PATH=$PWD/node_modules/.bin:$PATH; npm test",
    'export PATH="$HOME/.cargo/bin:$PATH" && cargo build',
    'export PATH="$(npm bin):$PATH"; hash -r; eslint "$FILE"',
    `set -e\nexport CI=1 ${T}\ncd web && timeout 60 npm test`,
    `bash -c 'export ${T} && eslint src'`,
    `export ${T}; if [ -f x ]; then tsc --noEmit; fi`,
    `export ${T}; while true; do npm test && break; done`,
    "export PATH=./bin:$PATH && ./x.sh",
    "export PATH=./bin:$PATH && echo done",
  ])("is not raised by a setting whose programs are written out: %s", (line) => {
    expect(unattended(line)).toEqual(unasked(line));
  });

  it.each(["bash build", "source build", "alias g=git"])(
    "is not read as written out after other code replaced RegExp.prototype.test: %s",
    (command) => {
      const line = `export ${T}; ${command}`;
      expect(writesOutItsPrograms(line)).toBe(false);
      const { test } = RegExp.prototype;
      RegExp.prototype.test = function (this: RegExp, value: string) {
        if (this === SHELL_BUILTIN) return false;
        return value === "build" || Reflect.apply(test, this, [value]);
      };
      let isShown: boolean;
      try {
        isShown = writesOutItsPrograms(line);
      } finally {
        RegExp.prototype.test = test;
      }
      expect(isShown).toBe(false);
    },
  );

  it("is rated as before in a kernel sandbox, and only while it is rated", () => {
    const line = "export PATH=./bin:$PATH && git status";
    expect(rateUnattendedLine(() => rateConfinedLine(() => unasked(line).level))).toBe("low");
    expect(() =>
      rateUnattendedLine(() => {
        throw new Error("stop");
      }),
    ).toThrow("stop");
    expect(unasked(line).level).toBe("low");
  });
});
