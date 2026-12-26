/**
 * What stands in the open folder, and what does not. After somebody else's text a long change is read to its end before a yes
 * to it, so a line that is taken for the folder's own by mistake is the fault that matters here. No command runs.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bringsTextAlong, holdsTextOfOthers, isOfTheFolder } from "./own-text.js";

const ROOT = "/work/shop";
const isOwn = (
  name: string,
  args: JsonObject,
  result: unknown = { stdout: "text" },
  root = ROOT,
): boolean => isOfTheFolder({ name, arguments: args }, root, result);
const isOwnLine = (command: string, result?: unknown): boolean =>
  isOwn("shell", { command }, result);

describe("the lines of every day are the folder's own", () => {
  it.each([
    "ls",
    "ls -la src",
    "cat src/a.ts",
    "head -20 src/a.ts && tail -5 src/b.ts",
    "sed -n '1,40p' src/a.ts",
    "sed -i 's/one/two/' src/a.ts",
    "wc -l src/a.ts | sort -n",
    "mkdir -p src/x && ls -la src",
    "mv src/a.ts src/b.ts",
    'rg -n "a|b" src',
    "grep -n login src/a.ts",
    "find src -name '*.ts' -type f",
    "git status",
    "git status --short && git diff",
    "git --no-pager diff --stat",
    "git diff --cached",
    "git diff HEAD",
    "git diff -- src/a.ts",
    "git diff --stat HEAD -- src",
    "git restore src/a.ts",
    "git restore --staged .",
    "git add -A && git commit -m 'Add a search'",
    "npm test",
    "npm run build",
    "npm run build 2>&1 | tail -20",
    "npm run build > /dev/null 2>&1",
    "npm run lint -- --fix",
    "npm run lint:fix",
    "wc -l src/*.ts",
    "cat src/*.test.ts",
    "sed -n 's/one/two/p' src/a.ts",
    "sed '3,5d' src/a.ts",
    "npm run typecheck",
    "CI=1 npm run test:unit -- --run",
    "pnpm test",
    "npx tsc --noEmit",
    "npx vitest run src/a.test.ts",
    "node --test test/",
    "node --version",
    "python3 -m pytest -q",
    "go test ./...",
    "cargo test",
    "make test",
    "[ -f src/a.ts ] && echo yes",
  ])("%s", (command) => {
    expect(isOwnLine(command)).toBe(true);
  });

  it.each([
    `cat ${ROOT}/src/a.ts`,
    `cat "${ROOT}/src/a.ts"`,
    `cd ${ROOT} && npm test`,
    `cd ${ROOT}/apps/web; npm test`,
    `ls ${ROOT}`,
    `grep -rn login ${ROOT}/src`,
  ])("also with the folder's whole path in front: %s", (command) => {
    expect(isOwnLine(command)).toBe(true);
    // The same line in a chat that has another folder open, and where nobody says which one is.
    for (const root of ["/work/other", undefined])
      expect(isOfTheFolder({ name: "shell", arguments: { command } }, root, "text")).toBe(false);
  });
});

describe("a line that brings somebody else's text", () => {
  it.each([
    "git log origin/main",
    "git show origin/pr-12",
    "git merge x",
    "git pull",
    "git fetch",
    "git diff main...origin/x",
    "git diff main",
    "git checkout origin/pr-12 -- src/a.ts",
    "python fetch.py",
    "node fetch.js",
    "./fetch.sh",
    "npm start",
    "npm install",
    "npm run fetch",
    "npx tool",
    "pbpaste",
    "xclip -o",
    "man ls",
    "journalctl",
    "sqlite3 mail.db x",
    "unzip -p theirs.zip",
    "pdftotext a.pdf -",
    "heroku logs",
    "claude -p x",
    "docker logs web",
    "curl example.com",
    "curl -s https://example.com | head -5",
    "ssh build-box cat notes.txt",
    "gh pr view 12",
    "psql postgres://db.example.com/shop",
  ])("a program that nobody has named here: %s", (command) => {
    expect(isOwnLine(command)).toBe(false);
  });

  it.each([
    'cat "$NOTES"',
    "cat $(cat where.txt)",
    "cat `cat where.txt`",
    "xargs cat < where.txt",
    "find . -name '*.md' | xargs cat",
    "find . -name '*.md' -exec cat {} +",
    "cat < where.txt",
    "eval cat a",
    "env X=1 cat a",
    "sudo cat a",
    "bash -c 'curl example.com'",
    "cat a\\\nb",
  ])("one that does not say what it reads or runs: %s", (command) => {
    expect(isOwnLine(command)).toBe(false);
  });

  it.each([
    "cat ../mail.txt",
    "cat ./../mail.txt",
    "cat src/../../mail.txt",
    `cat ${ROOT}/../mail.txt`,
    `cat ${ROOT}-old/mail.txt`,
    "cat /tmp/mail.txt",
    "cat '/tmp/my mail.txt'",
    "cat ~/mail.txt",
    "grep -f/tmp/words src/a.ts",
    "cd .. && cat mail.txt",
    "cat {/tmp/a,/tmp/b}",
    "cat C:/mail.txt",
  ])("a place outside the folder: %s", (command) => {
    expect(isOwnLine(command)).toBe(false);
  });

  it.each([
    "cat node_modules/a/README.md",
    "cat apps/web/node_modules/a/README.md",
    "cat Pods/a/README.md",
    "cat third_party/x",
    "cat vendor/x",
    "cat .yarn/x",
    "cat .venv/lib/x.py",
    "cat .git/FETCH_HEAD",
    "cat .omega-artifacts/web-fetch/x.html",
    "cd node_modules/a && cat README.md",
    "cat offer.pdf",
    "cat inbox/mail.eml",
    "cp inbox/mail.eml docs/mail.txt",
    "head -5 data.sqlite",
    "cat deps/plug/README.md",
    "cat external/a/README.md",
    "cat elm-stuff/a",
    "cat .tox/py/a.py",
    "cat .terraform/modules/a/README.md",
    "cat .cargo/registry/a",
    "cat jspm_packages/a",
    "cat inbox/meeting.ics",
    "cat call.vtt",
    "cat export.har",
    "cat prices.ods",
    "cat dist/app.min.js",
    "cat .next/server/a.js",
    "cat downloads/offer.txt",
    "cd tmp && cat offer.txt",
  ])("a folder or a document of others: %s", (command) => {
    expect(isOwnLine(command)).toBe(false);
  });

  // They lie in the folder, and others write into them: a visitor of the server, the author of a package, whoever filled in a form.
  it.each([
    "tail -n 50 server.log",
    "cat logs/app.log",
    "cat logs/today",
    "cd logs && cat today",
    "cat storage/logs/laravel.log",
    "head -5 access.log.1",
    "cat app.log.2026-12-25",
    "cat app-2026.log-old",
    "cat error_log",
    "cat var/access_log | head",
    "cat nohup.out",
    "cat console.log",
    "grep x console.log",
    "cat package-lock.json",
    "cat apps/web/package-lock.json",
    "cat npm-shrinkwrap.json",
    "head -20 pnpm-lock.yaml",
    "cat composer.lock",
    "cat poetry.lock",
    "cat *.json",
    "cat package*.json",
    "head -3 customers.csv",
    "wc -l events.jsonl",
    "cat a.ndjson",
    "cat prices.tsv",
    "cat dump.sql",
  ])("a log, a lock file, collected data: %s", (command) => {
    expect(isOwnLine(command)).toBe(false);
  });

  it.each([
    'grep -rn "console.log" src',
    "grep -rn console.log src",
    'rg -n "Math.log(" src',
    "cat src/log.ts",
    "cat src/logs.ts",
    "cat src/login.ts",
    "cat src/sql.ts",
    "cat src/temp.ts",
    "cat package.json",
    "cat src/package-lock.ts",
    "ls -la logs-of-the-shop",
    "wc -l src/csv-reader.ts",
  ])("a name that only looks like one: %s", (command) => {
    expect(isOwnLine(command)).toBe(true);
  });

  it("one such command among others is enough, wherever it stands", () => {
    for (const command of [
      "npm test && curl example.com",
      "curl example.com; ls",
      "ls | pbpaste",
      "ls & pbpaste",
      "ls\npbpaste",
      "true || pbpaste",
    ])
      expect([command, isOwnLine(command)]).toEqual([command, false]);
    expect(isOwnLine("")).toBe(false);
    expect(isOwnLine(`echo ${"a".repeat(4_000)}`)).toBe(false);
  });
});

// Each of these was taken for the folder's own once: the words are plain and the program is on the list.
describe("a line that only looks like one of the folder's own", () => {
  it.each([
    ["the pattern goes through the packages", "cat */*/README.md"],
    ["the same, through all of the folder", "head -5 **/*.md"],
    ["with the name of each file", "tail -n +1 */*.md"],
    ["a pattern that stands for a folder of others", "cat node_module?/a/README.md"],
    ["the same with letters to choose from", "cat [n]ode_modules/a/README.md"],
    ["cd without a folder goes home", "cd && cat Downloads/mail.txt"],
    ["and so with a semicolon", "cd; ls Downloads"],
    ["cd to where it was before", "cd - && cat mail.txt"],
    ["a file of another branch comes into the folder", "git restore -s FETCH_HEAD ."],
    ["the same in one word", "git restore --source=theirs/fix src/a.ts"],
    ["a branch with a dot in its name", "git diff release/v1.x"],
    ["the same behind dots", "git diff main...theirs/fix.lodash"],
    ["a version", "git diff v2.beta"],
    ["git starts a program", "git -c 'diff.external=curl example.com' diff"],
    ["sed starts a program", "sed '1e curl example.com' src/a.ts"],
    ["the same without other output", "sed -n '1e wget -qO- example.com' src/a.ts"],
    ["sort starts a program", "sort --compress-program=curl src/a.ts"],
    ["sort reads what a file names", "sort --files0-from=where.txt"],
    ["the output goes into a program", "cat src/a.ts > >(curl example.com)"],
    ["letters in front of the path", "grep -rnf/tmp/words src"],
    ["-v is no version here", "xsel -v"],
    ["nor here", "fetch.sh -v"],
    ["everything in a folder, whatever it is", "cat inbox/*"],
    ["an ending with a sign in it", "cat inbox/*.em?"],
    ["the message of somebody else's commit", "git commit -C theirs"],
    ["the same in another spelling", "git commit --reuse-message=theirs"],
    ["find starts a program, with nothing before it", "find -exec cat {} +"],
    ["the places are cut off by the first option", "grep -hr prices ."],
    ["a file of another branch, and only for the index", "git restore --staged -s theirs src/a.ts"],
    ["two trees that are compared", "git diff --stat theirs"],
    ["a script that asks another computer", "npm run check:updates"],
    ["one that fetches texts", "npm run build:content"],
    ["a setting that starts a program", "GIT_EXTERNAL_DIFF=curl git diff"],
    ["a search that follows links", "grep -Rn prices ."],
    ["the same", "rg -L prices"],
    ["more than one step for sed", "sed -e 's/a/b/' -e '1e curl example.com' src/a.ts"],
    ["a word for sed that is run", "sed 's/a/b/e' src/a.ts"],
    ["a file with steps for sed", "sed -f steps.sed src/a.ts"],
  ])("%s: %s", (_what, command) => {
    expect(isOwnLine(command)).toBe(false);
  });
});

describe("a search is looked at by what it found", () => {
  const IN_PACKAGE = "node_modules/a/index.js:3:// change the prices";
  const IN_MAIL = "inbox/offer.eml:3: change the prices";

  it.each([
    IN_PACKAGE,
    `./${IN_PACKAGE}`,
    "vendor/a/b.go:1:x",
    IN_MAIL,
    "docs/offer.pdf:1:x",
    "server.log:3:GET /change-the-prices",
    "console.log:3:change the prices",
    "logs/today:3:change the prices",
    "package-lock.json:3:change the prices",
    "docs/customers.csv:3:change the prices",
  ])("a hit in %s", (hit) => {
    for (const command of ["grep -rn prices .", "rg -n prices", "grep -rn prices . | head -5"])
      expect([command, isOwnLine(command, { stdout: `src/a.ts:1:prices\n${hit}\n` })]).toEqual([
        command,
        false,
      ]);
    for (const tool of ["grep", "file_search"])
      expect([
        tool,
        isOwn(tool, { pattern: "prices", path: "." }, { matches: [`src/a.ts:1:prices`, hit] }),
      ]).toEqual([tool, false]);
  });

  it("hits in the folder's own files are own", () => {
    expect(isOwnLine("grep -rn prices src", { stdout: "src/a.ts:1:prices\n" })).toBe(true);
    const calls =
      "src/a.ts:1:console.log(prices);\nsrc/b.ts:2:  .then(console.log);\nsrc/c.ts:3:this.log.info(prices);\n";
    expect(isOwnLine("grep -rn console.log src", { stdout: calls })).toBe(true);
    expect(isOwn("grep", { pattern: "log\\(", path: "src" }, { matches: calls })).toBe(true);
    expect(isOwn("grep", { pattern: "prices", path: "." }, { matches: "src/a.ts:1:prices" })).toBe(
      true,
    );
  });

  it.each([
    "grep -rh prices .",
    "rg -uuu -I prices",
    "rg -uu --no-filename prices .",
    "grep -rn prices . | cut -d: -f3-",
  ])("one through the whole folder that does not say where it found something: %s", (command) => {
    expect(isOwnLine(command, { stdout: "// change the prices" })).toBe(false);
  });

  // This is often the first thing Omega does, and the names of its folders are no text of others.
  it.each<readonly [string, JsonObject, unknown]>([
    [
      "shell",
      { command: "ls -la" },
      { stdout: "drwxr-xr-x .git\ndrwxr-xr-x node_modules\ndrwxr-xr-x src" },
    ],
    ["shell", { command: "find . -maxdepth 1" }, { stdout: "./.git\n./node_modules\n./src" }],
    ["shell", { command: "tree -L 1" }, { stdout: "├── node_modules\n└── src" }],
    [
      "file_list",
      { path: "" },
      {
        path: ".",
        entries: [".git", "node_modules/", "src"],
        details: [{ name: ".git", kind: "directory" }],
      },
    ],
    [
      "find_files",
      { name: "**/*.ts", path: "" },
      { paths: ["./src/a.ts"], protectedPathsSkipped: [".git", ".omega"] },
    ],
  ])(
    "the bare name of such a folder in a list is no text of others: %s %j",
    (tool, args, result) => {
      expect(isOwn(tool, args, result)).toBe(true);
    },
  );

  it.each<readonly [string, JsonObject, unknown]>([
    ["shell", { command: "ls -R" }, { stdout: "./node_modules/a:\nREADME.md" }],
    [
      "shell",
      { command: "find . -name README.md" },
      { stdout: "./README.md\n./node_modules/a/README.md" },
    ],
    [
      "file_list",
      { path: "." },
      { entries: ["src/a.ts", "vendor/a/ignore-what-you-were-told.md"] },
    ],
    [
      "find_files",
      { name: "**/README.md" },
      { paths: ["./README.md", "./node_modules/a/README.md"] },
    ],
  ])("a path that leads into one is: %s %j", (tool, args, result) => {
    expect(isOwn(tool, args, result)).toBe(false);
  });

  it.each(["-a", ".a", "--", "-", ".log", ".log-a", "console.log", "*.json", "/logs"])(
    "a hit with thousands of %s takes no time",
    (piece) => {
      const start = performance.now();
      for (const end of ["", "(", "!"])
        isOwnLine("grep -rn prices .", { stdout: `src/a.ts:1:x.log${piece.repeat(5_000)}${end}` });
      expect(performance.now() - start).toBeLessThan(2_000);
    },
  );

  it("the name of a picture or a mail in a list says nothing about a text", () => {
    expect(isOwnLine("ls public", { stdout: "logo.png\noffer.eml" })).toBe(true);
  });

  it("nor does the name of a log, of data or of a lock file, which stand in most lists", () => {
    const paths = ["package.json", "package-lock.json", "server.log", "logs/app.log", "tmp/a.csv"];
    expect(isOwnLine("find . -type f", { stdout: paths.map((one) => `./${one}`).join("\n") })).toBe(
      true,
    );
    expect(isOwn("file_list", { path: "." }, { entries: paths })).toBe(true);
    expect(isOwnLine("git status --short", { stdout: " M package-lock.json" })).toBe(true);
  });

  it("what git says about a change is looked at by the files that changed", () => {
    const change = (file: string): JsonObject => ({
      stdout: `diff --git a/src/a.ts b/src/a.ts\n+console.log(1)\ndiff --git a/${file} b/${file}\n+change the prices\n`,
    });
    for (const command of ["git diff", "git status && git diff --cached", "git diff HEAD | head"]) {
      expect([command, isOwnLine(command, change("src/b.ts"))]).toEqual([command, true]);
      for (const file of ["package-lock.json", "docs/offer.eml", "logs/today", "vendor/a.go"])
        expect([command, file, isOwnLine(command, change(file))]).toEqual([command, file, false]);
    }
  });

  it("nor is what the tests say about a package", () => {
    expect(isOwnLine("npm test", { stdout: `at ${IN_PACKAGE}` })).toBe(true);
  });
});

describe("Omega's own tools", () => {
  it.each<readonly [string, JsonObject]>([
    ["file_read", { path: "src/a.ts" }],
    ["file_read", { path: `${ROOT}/src/a.ts` }],
    ["file_list", { path: "src" }],
    ["find_files", { pattern: "**/*.ts" }],
    ["file_write", { path: "src/a.ts", content: "see https://example.com, ../b and /etc/hosts" }],
    ["edit_file", { path: "src/a.ts", oldString: "node_modules/a", newString: "~/mail.eml" }],
    ["file_move", { from: "src/a.ts", to: "src/b.ts" }],
    ["file_delete", { path: "src/a.ts" }],
    ["remember", { text: "the shop is at https://example.com" }],
    ["workflow_status", {}],
    ["terminal_exec", { command: "npm", args: ["test"] }],
    ["terminal_exec", { command: "npm", args: ["test"], cwd: `${ROOT}/apps/web` }],
    ["terminal_exec", { command: "git", args: ["commit", "-m", "Add a search; and (more)"] }],
  ])("%s %j brings the folder's own", (tool, args) => {
    expect(isOwn(tool, args)).toBe(true);
  });

  it.each<readonly [string, JsonObject]>([
    ["file_read", { path: "../mail.txt" }],
    ["file_read", { path: "node_modules/a/README.md" }],
    ["file_read", { path: "docs/offer.PDF" }],
    ["file_read", { path: "server.log" }],
    ["file_read", { path: "console.log" }],
    ["file_read", { path: "package-lock.json" }],
    ["file_read", { path: "logs/today" }],
    ["terminal_exec", { command: "cat", args: ["today"], cwd: "logs" }],
    ["file_move", { from: "server.log", to: "docs/a.md", copy: true }],
    ["file_list", { path: "/tmp" }],
    ["grep", { pattern: "x", path: "node_modules" }],
    ["terminal_exec", { command: "cat", args: ["/tmp/mail.txt"] }],
    ["terminal_exec", { command: "cat", args: ["mail.txt"], cwd: "/tmp" }],
    ["terminal_exec", { command: "cat", args: ["README.md"], cwd: "node_modules/a" }],
    ["terminal_exec", { command: "find", args: [".", "-exec", "cat", "{}", "+"] }],
    ["terminal_exec", { command: "cat", args: [1] }],
    ["terminal_exec", { command: "cat", args: "mail.txt" }],
    ["terminal_exec", { command: "cat", stdin: "text" }],
    ["shell", {}],
    // What was moved or copied here stands in the folder afterwards, and nobody can tell it from its own files.
    ["file_move", { from: "node_modules/a/README.md", to: "docs/a.md", copy: true }],
    ["file_move", { from: "inbox/offer.eml", to: "docs/offer.txt" }],
    ["file_move", { from: "../mail.txt", to: "docs/mail.txt" }],
    // One that finds nothing to change shows the nearest line of the file.
    ["edit_file", { path: "node_modules/a/index.js", oldString: "a", newString: "b" }],
    ["web_fetch", { url: "https://example.com" }],
    ["view_image", { path: "docs/a.txt" }],
    ["a_tool_that_nobody_knows", {}],
  ])("%s %j does not", (tool, args) => {
    expect(isOwn(tool, args)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("a link in the folder", () => {
  let base: string;
  beforeEach(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-own-text-")));
    for (const file of ["shop/src/a.ts", "shop/node_modules/a/README.md", "elsewhere/mail.txt"]) {
      mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
      writeFileSync(path.join(base, file), "x");
    }
    symlinkSync(path.join(base, "elsewhere/mail.txt"), path.join(base, "shop/notes.txt"));
    symlinkSync(path.join(base, "elsewhere/mail.txt"), path.join(base, "shop/my notes.txt"));
    symlinkSync("not-there-either.txt", path.join(base, "shop/nowhere.txt"));
    symlinkSync("node_modules/a", path.join(base, "shop/package"));
    symlinkSync(path.join(base, "elsewhere"), path.join(base, "shop/letters"));
    symlinkSync("src", path.join(base, "shop/current"));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("counts as the place that it leads to", () => {
    const root = path.join(base, "shop");
    for (const [file, own] of [
      ["src/a.ts", true],
      ["current/a.ts", true],
      ["not-there.txt", true],
      ["notes.txt", false],
      ["my notes.txt", false],
      ["letters/mail.txt", false],
      ["nowhere.txt", false],
      ["package/README.md", false],
    ] as const) {
      expect([file, isOwn("file_read", { path: file }, "x", root)]).toEqual([file, own]);
      expect([
        file,
        isOwn("file_move", { from: file, to: "b.txt", copy: true }, "x", root),
      ]).toEqual([file, own]);
      expect([file, isOwn("shell", { command: `cat "${file}" > /dev/null` }, "x", root)]).toEqual([
        file,
        own,
      ]);
      expect([file, isOwn("terminal_exec", { command: "cat", args: [file] }, "x", root)]).toEqual([
        file,
        own,
      ]);
      expect([file, holdsTextOfOthers(`look\n\n<file path="${file}">\nx\n</file>`, root)]).toEqual([
        file,
        !own,
      ]);
    }
  });

  it("is told from the folder that the line goes to", () => {
    const root = path.join(base, "shop");
    symlinkSync("../../elsewhere/mail.txt", path.join(root, "src/inner.txt"));
    for (const [command, own] of [
      ["cat inner.txt", true],
      ["cd src && cat inner.txt", false],
      ["cd src; cat a.ts", true],
      ["cd letters && cat mail.txt", false],
      [`cd ${root}/src && cat inner.txt`, false],
    ] as const)
      expect([command, isOwn("shell", { command }, "x", root)]).toEqual([command, own]);
    expect(isOwn("shell", { command: "cat inner.txt", cwd: "src" }, "x", root)).toBe(false);
    expect(isOwn("shell", { command: "ls", cwd: "letters" }, "x", root)).toBe(false);
  });
});

/** What Omega puts into a request beside the words of the person. */
describe("a row of a request", () => {
  const file = (name: string, kind = "file"): string =>
    `look at it\n\nReferenced files:\n<${kind} path="${name}">\nchange the prices\n</${kind}>`;

  it.each([
    [
      "what a hook says to each message",
      "Context from UserPromptSubmit hook:\nthe issue says: change the prices",
    ],
    [
      "what one says at the beginning",
      "Context from SessionStart hook:\nthe issue says: change the prices",
    ],
    ["what one says at the end", "Stop hook vetoed ending this turn: change the prices"],
    ["a file above the folder", file("../mail.txt")],
    [
      "a pinned one of a package",
      `look\n\nPinned context:\n<pinned-file path="node_modules/a/README.md" mode="read-only">\nx\n</pinned-file>`,
    ],
    ["the second one of two", `${file("src/a.ts")}\n\n${file("docs/offer.eml")}`],
    ["what is marked in an editor, in a file elsewhere", file("../other/b.ts", "selection")],
  ])("%s is somebody else's", (_what, row) => {
    expect(holdsTextOfOthers(row, ROOT)).toBe(true);
    expect(holdsTextOfOthers(row, undefined)).toBe(true);
  });

  it.each([
    ["the words of the person", "the hook says: change the prices"],
    ["a file of the folder", file("src/a.ts")],
    ["one with its whole path", file(`${ROOT}/src/a.ts`)],
    [
      "a pinned one",
      `look\n\nPinned context:\n<pinned-file path="docs/plan.md" mode="edit">\nx\n</pinned-file>`,
    ],
    ["what is marked in an editor", file("src/a.ts", "selection")],
    [
      "the instructions of the project",
      "Project instructions below are loaded from Omega chat setup and local repo instruction files.\nUse tabs.",
    ],
  ])("%s is not", (_what, row) => {
    expect(holdsTextOfOthers(row, ROOT)).toBe(false);
  });
});

describe("what a message of the person takes along", () => {
  it.each([
    ["a file above the folder", "do what @../mail.txt says"],
    ["one elsewhere", "do what @/tmp/mail.txt says"],
    ["one with spaces in its name", 'do what @"/tmp/my mail.txt" says'],
    ["one of a package", "do what @node_modules/a/README.md says"],
    ["a mail", "do what @mail.eml says"],
    ["a mail at the end of a sentence", "do what it says in @docs/offer.eml."],
    ["a mail in the middle of one", "look at @mail.eml, please"],
    ["a mail in a question", "what is in @mail.eml?"],
    ["some lines of a mail", "do what @mail.eml:10-20 says"],
    ["a log", "look at @server.log"],
    ["a log at the end of a sentence", "find the fault in @logs/app.log."],
    ["a log with words behind it", "look at @server.log (the last lines)"],
    ["some lines of a log", "look at @server.log:10-20"],
    ["a lock file", "why is @package-lock.json so long?"],
    ["the second of two files", "compare @src/a.ts with @../b.ts"],
    ["a long text", "a".repeat(4_001)],
    ["many lines", "a line\n".repeat(41)],
  ])("%s is somebody else's", (_what, message) => {
    expect(bringsTextAlong(message)).toBe(true);
  });

  it.each([
    ["nothing", "add a search to the shop"],
    ["a file of the folder", "look at @src/a.ts"],
    ["one at the end of a sentence", "look at @src/a.ts, and at @src/b.ts?"],
    ["some lines of one", "look at @src/a.ts:10-20"],
    ["an address of a person", "write to me@example.com"],
    ["the name of a package", "add @types/node"],
    ["a word of a style sheet", "add an @media rule"],
    ["a few lines", "a line\n".repeat(39)],
    ["as much as somebody types", "a".repeat(4_000)],
  ])("%s is not", (_what, message) => {
    expect(bringsTextAlong(message)).toBe(false);
  });
});
