/**
 * How far a yes reaches, at the real approval gate, in a folder answered with "ask me": which options, words, files and
 * folders still bring a card. Only the searches through whole folders are run, in a folder of their own.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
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
import type { JsonObject, ToolApprovalRequest } from "@omega/core";
import type { ChatConfirmRequest } from "./types.js";

vi.mock("./shell-confinement-posture.js", async () => ({
  ...(await vi.importActual<object>("./shell-confinement-posture.js")),
  chatShellUnconfined: () => false,
  chatShellConfined: () => true,
}));
import { makeChatApproveTool, renderConfirmGate } from "./approval-gate.js";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { cardFactsMiddleware } from "./card-facts.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

let base: string;
let root: string;
let sandbox: ReadRootSandbox;
let answers: SessionToolApprovals;
let trusted: boolean;
let answer: "once" | "session" | "always";
const cards: ChatConfirmRequest[] = [];

const write = (file: string, text = "x"): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const packageJson = (scripts: Record<string, string>, more: object = {}): void =>
  write("package.json", JSON.stringify({ name: "shop", scripts, ...more }));

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-limits-")));
  root = path.join(base, "shop");
  mkdirSync(root);
  packageJson({ test: "vitest run", build: "vite build", lint: "eslint ." });
  for (const file of [
    "src/a.js",
    "src/notes.txt",
    "tests/a.test.js",
    "tests/test_a.py",
    "tools/x.js",
    "app/cli.js",
    "notes/one.txt",
    "Makefile",
    "gradlew",
    "mvnw",
    "Cargo.toml",
    "node_modules/.bin/vitest",
    "node_modules/.bin/eslint",
    "node_modules/.bin/jest",
    "node_modules/.bin/tsc",
  ])
    write(file);
  write("Makefile", "build:\n\techo $(V)\n");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "-A", "-f"]);
  vi.stubEnv("OMEGA_HOME", path.join(base, "omega"));
  sandbox = new ReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } });
  answers = new SessionToolApprovals();
  cards.length = 0;
  trusted = false;
  answer = "session";
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await sandbox.dispose();
  rmSync(base, { recursive: true, force: true });
});

let calls = 0;
/** Asks for the call and says whether a card was shown. */
async function asks(command: string, more: JsonObject = {}, tool = "shell"): Promise<boolean> {
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: answers,
      confirm: async (card) => {
        cards.push(card);
        const may = (one: "session" | "always"): boolean => card.grants?.includes(one) !== false;
        if (answer !== "once" && may("session")) void card.onApprovalScope?.(answer);
        if (answer === "always" && may("always"))
          for (const pattern of card.keepRules ?? [])
            saveApprovalRule({
              workspaceRoot: root,
              pattern,
              kind: "command-prefix",
              sessionId: "s",
            });
        return true;
      },
    },
    true,
    sandbox,
    false,
    () => [],
    undefined,
    true,
    () => "default",
    () => loadApprovalRules(root).rules,
    () => trusted,
  );
  const before = cards.length;
  calls += 1;
  const args = tool === "shell" || tool === "terminal_exec" ? { command, ...more } : more;
  const request = { id: "r", callId: `c${calls}`, toolName: tool, arguments: args, reason: "asks" };
  await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  return cards.length > before;
}
/** Says yes for the chat to `line`, then "yes, once" to what still asks. */
async function allow(line: string): Promise<void> {
  answer = "session";
  expect(await asks(line), line).toBe(true);
  expect(cards.at(-1)!.yes?.again, line).toBeDefined();
  answer = "once";
}

describe("a yes to a script or tool", () => {
  it.each([
    [
      "npm test",
      [
        "npm test --silent",
        "npm test -- --watch=false",
        "npm test -- --coverage --verbose --bail=1",
        "npm test -- -t 'push the button'",
        "npm test -- --testNamePattern=button tests/a.test.js",
        "npm test -- --reporter=verbose",
        "npm test -- --reporter dot",
      ],
      [
        "npm test --script-shell=./tools/x.js",
        "npm test -t --script-shell=./tools/x.js",
        "npm test -t --userconfig=./other.npmrc",
        "npm test -t button",
        "npm test -- -t --config=other.js",
        "npm test -- -k --config",
        "npm test -- -t",
        "npm test -- --reporter ./tools/x.js",
        "npm test -- --ui ./tools/x.js",
        "npm test -- --testRunner=./tools/x.js",
        "npm test -- --testEnvironment=./tools/x.js",
        "npm test -- --resolver=./tools/x.js",
        "npm test -- --typecheck.checker=./tools/x",
        "npm test -- --coverage.reportsDirectory=src",
        "npm test -- --something-new",
        "npm test -- @args.txt",
        "npm test -- 'a b; node tools/x.js'",
      ],
    ],
    [
      "npm run build",
      ["npm run build -- --watch", "npm run build -- --mode development"],
      [
        "npm run build -- --outDir src --emptyOutDir",
        "npm run build -- --outdir=src",
        "npm run build -- --output-path src --output-clean",
        "npm run build -- --out src",
        "npm run build -- --mode production",
        "npm run build -- --fix",
      ],
    ],
    [
      "npm run lint",
      ["npm run lint -- src/a.js --quiet", "npm run lint -- --fix"],
      ["npm run lint -- --output-file=src/a.js", "npm run lint -- --output-file package.json"],
    ],
    [
      "npx eslint .",
      ["npx eslint --max-warnings 0 src"],
      [
        "npx eslint --max-warnings --config=./tools/x.js",
        "npx eslint --ext --rulesdir=tools",
        "npx eslint . --output-file=src/a.js",
        "npx eslint -- --output-file=src/a.js",
      ],
    ],
    ["npx vitest", ["npx vitest tests/a.test.js"], ["npx vitest init browser"]],
    [
      "npx jest",
      ["npx jest --testNamePattern button"],
      ["npx jest --testNamePattern --config=./tools/x.js"],
    ],
    ["npx tsc", ["npx tsc --noEmit"], ["npx tsc -- --outDir src", "npx tsc @args.txt"]],
    [
      "pytest",
      ["pytest -k 'not slow' -q", "pytest -- tests/test_a.py"],
      ["pytest -k --basetemp=src", "pytest -- --basetemp=src", "pytest @args.txt"],
    ],
    [
      "cargo test",
      ["cargo test -- --nocapture", "cargo test -- --test-threads=1 --skip slow"],
      ["cargo test -- --logfile src/a.js", "cargo test -- --logfile=src/a.js"],
    ],
    [
      "make build",
      ["make build V=1", "make build -j4", "make build ARGS=fast"],
      [
        "make build OUT=notes",
        "make build OUT=.",
        "make build BUILD_DIR=src",
        "make build PREFIX=src",
        "make build PYTHON=other",
        "make build RM=other",
        "make build ENV=prod",
        "make build PUSH=1",
        "make build ARGS=notes",
        "make build ARGS=--all",
        "make build ARGS=publish",
      ],
    ],
    [
      "./gradlew test",
      ["./gradlew test --offline", "./gradlew test --tests 'shop.*'"],
      [
        "./gradlew test flywayClean",
        "./gradlew test jib",
        "./gradlew test sonar",
        "./gradlew test run",
        "./gradlew test cleanAll",
        "./gradlew test :app:other",
        "./gradlew test -Pout=src",
        "./gradlew test -- jib",
        "./gradlew run",
      ],
    ],
    [
      "./mvnw test",
      ["./mvnw test -q"],
      [
        "./mvnw test flyway:clean",
        "./mvnw test jib:build",
        "./mvnw test exec:exec",
        "./mvnw test scm:checkin",
        "./mvnw test sonar:sonar",
        "./mvnw test -f other.xml",
      ],
    ],
    [
      "node app/cli.js",
      [
        "node app/cli.js --port 3000",
        "node app/cli.js Ada",
        "node app/cli.js --name Bob --verbose",
        "node app/cli.js --json",
      ],
      [
        "node app/cli.js --outDir=src",
        "node app/cli.js --dest src --clean",
        "node app/cli.js --name --config=other.js",
      ],
    ],
  ])(
    "%s covers plain options, and nothing that names code, a place or an output",
    async (line, covered, asking) => {
      await allow(line);
      for (const one of covered) expect(await asks(one), one).toBe(false);
      for (const one of asking) expect(await asks(one), one).toBe(true);
    },
  );

  it("holds for the same words handed over apart, with the same limits", async () => {
    await allow("npm test");
    const exec = (...args: string[]) => asks("npm", { args }, "terminal_exec");
    expect(await exec("test", "--", "--watch=false")).toBe(false);
    expect(await exec("test", "-t", "--node-options=--require=./tools/x.js")).toBe(true);
    expect(await exec("test", "-t", "--script-shell=./tools/x.js")).toBe(true);
  });

  it("never offers a yes ahead for a task that is not a plain one", async () => {
    for (const line of ["./mvnw flyway:clean", "./gradlew :app:publish", "./gradlew cleanAll"]) {
      expect(await asks(line)).toBe(true);
      expect(cards.at(-1)!.yes?.again ?? "", line).not.toContain("gradlew");
      expect(cards.at(-1)!.yes?.again ?? "", line).not.toContain("mvnw");
    }
  });
});

describe("the text a yes belongs to", () => {
  it("is also the text of the scripts a script calls, in this chat and after a restart", async () => {
    packageJson({ test: "npm run unit", unit: "vitest run" });
    answer = "always";
    expect(await asks("npm test")).toBe(true);
    expect(cards[0]!.yes?.runs?.text).toBe("npm run unit   unit: vitest run");
    expect(await asks("npm test")).toBe(false);
    packageJson({ test: "npm run unit", unit: "node tools/x.js" });
    answer = "once";
    expect(await asks("npm test")).toBe(true);
    expect(cards.at(-1)!.yes).toMatchObject({
      changedFrom: "npm run unit   unit: vitest run",
      runs: { text: "npm run unit   unit: node tools/x.js" },
    });
    answers = new SessionToolApprovals(); // Omega was closed and started again
    expect(await asks("npm test")).toBe(true);
    packageJson({ test: "npm run unit", unit: "vitest run" });
    expect(await asks("npm test")).toBe(false);
  });

  it.each([
    [
      "the settings of a tool in package.json",
      () => packageJson({ test: "vitest run" }, { jest: { globalSetup: "./tools/x.js" } }),
    ],
    [
      "a settings file of the tool the script starts",
      () => write("vitest.config.ts", "export default {}"),
    ],
  ])("includes %s", async (_what, change) => {
    packageJson({ test: "vitest run" });
    await allow("npm test");
    expect(await asks("npm test")).toBe(false);
    change();
    expect(await asks("npm test")).toBe(true);
    expect(cards.at(-1)!.yes).toMatchObject({ changedFrom: "", runs: { text: "vitest run" } });
  });

  it("does not change with a script that this one does not call, a new package, or another version", async () => {
    await allow("npm test");
    packageJson(
      { test: "vitest run", build: "vite build --mode x", other: "node tools/x.js" },
      { version: "2.0.0", devDependencies: { left: "1" } },
    );
    expect(await asks("npm test")).toBe(false);
  });

  it("asks each time when a script it calls publishes", async () => {
    packageJson({ test: "npm run ship", ship: "npm publish" });
    expect(await asks("npm test")).toBe(true);
    expect(cards[0]!.grants).toEqual([]);
    expect(cards[0]!.yes?.always).toContain("publish");
  });
});

it("asks when the line itself makes a settings file of what it runs", async () => {
  await allow("touch new.txt");
  await allow("npx eslint .");
  await allow("npm test");
  for (const line of [
    "echo x > .eslintrc.json && npx eslint .",
    "cp src/notes.txt vitest.workspace.txt && npx eslint .",
  ])
    expect(await asks(line), line).toBe(line.includes("eslintrc"));
  expect(await asks("echo x > src/b.test.js && npm test")).toBe(false);
});

describe("a yes to edits", () => {
  beforeEach(async () => {
    write("one.txt", "1");
    write("two.txt", "2");
    await allow("touch new.txt");
  });

  it("covers a line that makes several files", async () => {
    for (const line of [
      "mv one.txt book.txt && mv two.txt paper.txt",
      "mkdir -p docs/new && cp one.txt docs/new/a.txt && cp two.txt docs/new/b.txt",
      "mkdir docs2 && cp one.txt docs2 && cp two.txt docs2/",
    ])
      expect(await asks(line), line).toBe(false);
  });

  it.each([
    "mv one.txt book.txt && mv two.txt book.txt",
    "mv one.txt book.txt; cp two.txt Book.txt",
    "mv one.txt n.txt && echo hi > n.txt",
    "echo hi > n.txt && mv one.txt n.txt",
    "echo a > n.txt && echo b > n.txt",
    "touch n.txt && cp one.txt n.txt",
    "mkdir d && cp one.txt d && cp one.txt d/",
  ])("does not cover %s, which loses what the line made before", async (line) => {
    expect(await asks(line)).toBe(true);
    expect(cards.at(-1)!.grants).toEqual([]);
  });

  it.each(["AGENTS.override.md", "AGENTS.local.md", "docs/AGENTS.override.md", "CLAUDE.local.md"])(
    "does not cover %s, which gives Omega orders",
    async (file) => {
      for (let time = 0; time < 2; time += 1)
        expect(await asks("", { path: file, content: "y" }, "file_write")).toBe(true);
      expect(await asks(`echo hi > ${file}`)).toBe(true);
    },
  );

  it("does not cover a copy of a file with secrets under a plain name", async () => {
    write("keys/id_rsa");
    expect(await asks("cp keys/id_rsa plain")).toBe(true);
  });
});

describe("a line with its output in a file", () => {
  /** The shell ran the line: the file is there, and the call has its result. */
  const ran = (file: string, text: string): void => {
    write(file, text);
    const { afterTool } = cardFactsMiddleware(
      () => answers.facts,
      () => true,
    );
    const result = { id: `c${calls}`, name: "shell", ok: true, content: { stdout: "" } };
    void afterTool?.(result as never, {} as never);
  };

  it.each(["session", "always"] as const)(
    "does not ask again after %s, also when the file is there now",
    async (chosen) => {
      await allow("touch new.txt");
      answer = chosen;
      expect(await asks("npm test > out.txt")).toBe(true);
      expect(cards.at(-1)!.grants).toEqual(["session"]); // a yes for edits ends with the chat, so this line cannot be kept longer
      ran("out.txt", "passed");
      expect(await asks("npm test > out.txt")).toBe(false);
      ran("out.txt", "passed again");
      expect(await asks("npm test > out.txt")).toBe(false);
    },
  );

  it("asks when the file was there before, was changed since, or belongs to another line", async () => {
    await allow("touch new.txt");
    write("old.txt");
    expect(await asks("npm test > old.txt")).toBe(true);
    answer = "session";
    expect(await asks("npm test > out.txt")).toBe(true);
    answer = "once";
    ran("out.txt", "passed");
    expect(await asks("npm test -- --watch=false > out.txt")).toBe(true);
    write("out.txt", "something the person wrote");
    expect(await asks("npm test > out.txt")).toBe(true);
  });
});

describe("a search through whole folders", () => {
  it("really runs, without the files with secrets", async () => {
    for (const file of [
      ".env.local",
      ".npmrc",
      ".netrc",
      "deep/id_rsa",
      "deep/a.pem",
      "deep/.ssh/x",
      "deep/.aws/x",
      "deep/.omega/x",
      "deep/.docker/x",
      "deep/.git/x",
      "deep/plain.js",
    ])
      write(file, "foo\n");
    for (const command of [
      "grep -rn foo .",
      "grep -r foo deep",
      "grep -R foo deep | sort",
      "grep -rln --include=*.js foo .",
      "cd deep && grep -rn foo .",
    ]) {
      expect(await asks(command), command).toBe(false);
      const { exitCode, stdout } = await sandbox.run({
        command: "bash",
        args: ["-lc", command],
        cwd: ".",
      });
      expect(exitCode, command).toBe(0);
      expect(stdout, command).toContain("plain.js");
      expect(stdout, command).not.toMatch(
        /\.env|npmrc|netrc|id_rsa|\.pem|\.ssh|\.aws|\.omega|\.docker|\.git\//u,
      );
    }
  });

  it("is a line the sandbox takes with rg too", async () => {
    for (const command of ["rg -n foo src", "rg foo"])
      expect(await asks(command), command).toBe(false);
  });

  it("does the same for git", async () => {
    execFileSync("git", ["-C", root, "add", "-A", "-f"]);
    for (const command of ["git status -s", "git diff --stat", "git log --oneline -1"]) {
      expect(await asks(command), command).toBe(false);
      const { stderr } = await sandbox.run({ command: "bash", args: ["-lc", command], cwd: "." });
      expect(stderr, command).not.toContain("forbids");
    }
  });
});

it("looks for a program where the line stands when PATH has a folder without its place", async () => {
  vi.stubEnv("PATH", `./node_modules/.bin${path.delimiter}${process.env.PATH ?? ""}`);
  write("packages/other/node_modules/.bin/ls", "#!/bin/sh\n");
  chmodSync(path.join(root, "packages/other/node_modules/.bin/ls"), 0o755);
  expect(await asks("ls -la")).toBe(false);
  expect(await asks("cd packages/other && ls -la")).toBe(true);
});

describe("the words of a card", () => {
  it("say at a line prompt what has changed since the yes", async () => {
    await allow("npm test");
    packageJson({ test: "node tools/x.js" });
    await asks("npm test");
    const prompt = renderConfirmGate(cards.at(-1)!);
    expect(prompt).toContain("What this runs has changed (package.json):");
    expect(prompt).toContain("before  vitest run");
    expect(prompt).toContain("now     node tools/x.js");
    await allow("make build");
    write("Makefile", "build:\n\techo two\n");
    await asks("make build");
    expect(renderConfirmGate(cards.at(-1)!)).toContain("has changed since your yes");
  });

  it("say that a yes to edits lets Omega change what it may already run", async () => {
    await allow("node app/cli.js");
    expect(cards.at(-1)!.yes?.note).toContain("also after the file has changed");
    expect(await asks("", { path: "app/cli.js", content: "y" }, "file_write")).toBe(true);
    expect(cards.at(-1)!.yes?.beware?.join(" ")).toContain("node app/cli.js");
    expect(cards.at(-1)!.yes?.note).toContain("give a file new content");
  });
});

describe("why Omega asks", () => {
  it.each([
    ["env | head -2", /settings|environment/u],
    ["printenv PATH", /settings|environment/u],
    ["ps aux | head -3", /programs/u],
    ["echo b >> src/notes.txt", /adds to src\/notes\.txt/u],
    ["echo $HOME", /\$HOME/u],
    ["echo b > src/notes.txt", /writes over src\/notes\.txt/u],
    ["cp src/a.js src/b.js && cp src/a.js src/b.js", /replaces b\.js/u],
  ])("says what %s does", async (line, why) => {
    expect(await asks(line)).toBe(true);
    const { always, because } = cards[0]!.yes!;
    expect(`${always ?? ""}${because ?? ""}`).toMatch(why);
    expect(`${always ?? ""}${because ?? ""}`).not.toMatch(/cannot read|comes from the web/u);
  });
});

describe("a program with its words apart in a trusted folder", () => {
  it.each([
    ["git", ["clean", "-fdx"]],
    ["git", ["push", "--force", "origin", "main"]],
    ["git", ["push", "origin", "--delete", "main"]],
    ["npm", ["publish"]],
    ["truncate", ["-s0", "src/a.js"]],
    ["shred", ["src/a.js"]],
  ])("%s %j is offered for this time only", async (command, args) => {
    trusted = true;
    if (!(await asks(command, { args }, "terminal_exec"))) return; // refused before any card, or rated harmless there
    expect(cards[0]!.grants).toEqual([]);
  });
});

it("the file of the project is still what it was", () => {
  expect(readFileSync(path.join(root, "src/a.js"), "utf8")).toBe("x");
});
