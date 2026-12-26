/** What a command line is to a person who may allow it: it only looks, it runs a script of the project, it makes files. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OpenFolder } from "./looking-commands.js";
import { readPlainCommandLine, withReplacedParts } from "./plain-command-line.js";
import {
  folderOfEdits,
  kindsOfLine,
  matchFamily,
  nameOfFolder,
  objectionToEdit,
  objectionToMove,
  objectionToPlace,
  whyAlwaysAsked,
  whyAsked,
  type AllowedFamily,
} from "./yes-kinds.js";

let base: string;
let shop: OpenFolder;
let home: OpenFolder;
const at = (file: string): string => path.join(shop.root, file);
const git = (...args: string[]): void =>
  void execFileSync("git", [
    "-C",
    shop.root,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    ...args,
  ]);
const packageJson = (scripts: Record<string, string>): string =>
  JSON.stringify({ name: "shop", scripts, workspaces: ["packages/*"] });

beforeAll(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-yes-kinds-")));
  const root = path.join(base, "home", "work", "shop");
  for (const folder of ["src", "tests", "packages/cli", "vendor/tool", "node_modules/.bin", "bin"])
    mkdirSync(path.join(root, folder), { recursive: true });
  mkdirSync(path.join(base, "outside"));
  mkdirSync(path.join(base, "home", "Pictures"));
  writeFileSync(path.join(base, "outside", "notes.txt"), "x");
  writeFileSync(path.join(base, "home", "Pictures", "one.jpg"), "x");
  writeFileSync(
    path.join(root, "package.json"),
    packageJson({ test: "vitest run", build: "tsc", ship: "npm publish" }),
  );
  writeFileSync(
    path.join(root, "packages/cli/package.json"),
    JSON.stringify({ name: "@shop/cli", scripts: { test: "vitest run cli" } }),
  );
  writeFileSync(path.join(root, "vendor/tool/package.json"), packageJson({ test: "vitest run" }));
  for (const file of [
    "README.md",
    "Makefile",
    "src/a.js",
    "src/b.js",
    "tests/a.test.js",
    "tests/test_a.py",
    ".env.local",
    "node_modules/.bin/vitest",
  ])
    writeFileSync(path.join(root, file), "x");
  symlinkSync(path.join(base, "outside", "notes.txt"), path.join(root, "src", "link.txt"));
  shop = { root, home: false, searchPath: "/usr/bin:/bin", looksForFolders: false };
  home = {
    root: path.join(base, "home"),
    home: true,
    searchPath: "/usr/bin:/bin",
    looksForFolders: false,
  };
  execFileSync("git", ["init", "-q", root]);
  git("add", "package.json", "packages", "src/a.js", "tests", "Makefile", "README.md");
  git("commit", "-q", "-m", "x");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** The kinds of a line in short: `looks`, the names of its families, `makes`, or why it is none. */
function kindOf(line: string, folder = shop, cwd = "."): string {
  const kinds = kindsOfLine(folder, line, cwd);
  if (kinds === undefined) return "not read";
  return kinds.steps
    .map((step) =>
      step.kind === "runs" ? step.family.name : step.kind === "other" ? "asks" : step.kind,
    )
    .join(" + ");
}

describe("reading a line", () => {
  it("reads words, quotes, joined commands and quiet output", () => {
    const commands = readPlainCommandLine(
      'CI=1 npm test -- \'a b\' "c" 2>&1 | tail -20; echo "exit $?" > out.txt',
    );
    expect(
      commands?.map(({ variables, words, output, afterPipe }) => [
        variables,
        words.map(({ text }) => text),
        output?.text,
        afterPipe,
      ]),
    ).toEqual([
      [["CI=1"], ["npm", "test", "--", "a b", "c"], undefined, false],
      [[], ["tail", "-20"], undefined, true],
      [[], ["echo", "exit $?"], "out.txt", false],
    ]);
  });

  it.each([
    "echo $HOME",
    "echo `date`",
    "cat < a",
    "a & b",
    "for f in a; do cat a; done",
    "cat ~/a",
    "{ ls; }",
    "ls \u200b",
    "echo 'a",
    "a |& b",
    "cat <<E\nx\nE",
    "ls # all",
  ])("does not read %j", (line) => expect(readPlainCommandLine(line)).toBeUndefined());

  it("puts other text into the line at its place", () => {
    const [command] = readPlainCommandLine("npx vitest run")!;
    const [program, name] = command!.words;
    expect(
      withReplacedParts("npx vitest run", [
        { start: program.end, end: program.end, text: " --no-install" },
      ]),
    ).toBe("npx --no-install vitest run");
    expect(
      withReplacedParts("npx vitest run", [{ start: program.start, end: name!.start, text: "" }]),
    ).toBe("vitest run");
  });
});

describe("lines that only look", () => {
  it.each([
    "ls -la",
    "ls *.md",
    "cat src/a.js | head -50",
    "head -50 README.md",
    "wc -l src/a.js",
    "sed -n '1,120p' src/a.js",
    "nl -ba src/a.js | sed -n '1,80p'",
    "rg -n foo src",
    "grep -n foo src/a.js",
    "grep -rn foo src",
    "git status",
    "git diff",
    "git log --oneline -5",
    "git show HEAD",
    "find . -name '*.js'",
    "find . -type f | wc -l",
    "pwd && ls -la",
    "node --version",
    "du -sh * | sort -h",
    "diff src/a.js src/b.js",
    "jq .name package.json",
    "jq '.scripts[\"test\"]' package.json",
    "cd src && cat a.js",
    "cd src && cat a.js; cat b.js",
    "grep -q x README.md && cd src && cat a.js",
    "printf '7\\n'",
    "npm ls",
    // What git shows, with the options that models like to write out.
    "git show --stat --oneline --decorate HEAD",
    "git show --format=fuller --no-ext-diff --unified=3 HEAD -- README.md",
    "git show --format=fuller --stat --patch HEAD",
    "git diff --no-ext-diff --unified=0 HEAD -- README.md",
    "git log -p -3 --no-ext-diff --decorate=short",
    "git diff-tree --no-commit-id --name-status -r HEAD",
    "git show-ref --verify --quiet refs/heads/main",
    "git clean -nd",
    "git clean -n -d -x",
    "git status --short && printf '\\nWould go:\\n' && git clean --dry-run -d",
    // Tests, pauses and ends of a line.
    "test -f README.md && cat README.md",
    "[ -f README.md ] && cat README.md",
    "test ! -e notes.txt && [ src/a.js -nt src/b.js ]",
    // They say whether a text is right, and start nothing of it.
    "node --check src/a.js",
    "node --check src/a.js && grep -n a.b src/a.js | head -20",
    "node --check src/a.js && wc -l src/a.js && echo ok",
    'for f in src/a.js src/b.js; do node --check "$f"; done',
    "bash -n src/a.js",
    "sh -n src/a.js; echo done",
    "sleep 5",
    "sleep 10 && tail -5 README.md",
    "sleep 1.5; sleep 28.5s",
    "set -e\nls\ngit status --short",
    "set -euo pipefail; cat README.md | head -5",
    "cat README.md || exit 1",
    "command -v node || command -v bun",
    "echo --- src; echo '---'",
    "id -un",
    "find . -type f | sort | sed 's#^./##' | head -20",
    "sed -E 's/(a+)b/\\1/g' README.md",
    "for i in 1 2 3; do sleep 2; echo step $i; done; echo finished",
  ])("%s", (line) => expect(new Set(kindOf(line).split(" + "))).toEqual(new Set(["looks"])));

  it.each([
    ["an option that is not on the list", "sort -o a src/a.js"],
    ["an option that starts a program", "find src -exec ls {} +"],
    ["a file that holds secrets", "cat .env.local"],
    ["a link that leads out of the folder", "cat src/link.txt"],
    ["the same link after cd", "cd src && cat link.txt"],
    ["a line that may not have left its folder", "grep -q x README.md && cd src; cat a.js"],
    ["the same behind ||", "grep -q x README.md || cd src && cat a.js"],
    ["a program that is not on the list", "awk '{print $1}' src/a.js"],
    ["a file it writes", "sort src/a.js > src/a.js"],
    ["a folder that is not there", "cd nowhere && ls"],
    ["a loop over what it reads", "while read f; do cat src/a.js; done"],
    ["a loop with a command that does more", "for f in src/a.js; do cat $f; rm $f; done"],
    ["a loop over a file that holds secrets", "for f in README.md .env.local; do cat $f; done"],
    ["a loop over a pattern", "for f in src/*.js; do cat $f; done"],
    ["a loop over what a program prints", "for f in $(ls src); do cat src/$f; done"],
    ["a loop with a value from outside", 'for f in a.js; do cat "$HOME/$f"; done'],
    ["a loop over a name that a shell uses", "for PATH in src; do ls; done"],
    ["the same in small letters, as zsh has it", "for path in src; do ls; done"],
    ["a loop over very many values", "for i in {1..21}; do echo $i; done"],
    ["a loop that writes a file", "for f in a b; do cat src/$f.js; done > out.txt"],
    ["a loop whose words go into a shell", "for f in a b; do echo rm $f; done | sh"],
    ["a loop whose words become names", "for f in a b; do echo $f; done | xargs rm"],
    ["a choice with a command that does more", "if [ -f README.md ]; then rm README.md; fi"],
    ["a test that is a command", "if npm test; then cat README.md; fi"],
    ["another git command", "git fetch"],
    ["a filter that reads the environment", "jq '.[env.HOME]' package.json"],
    ["a version the project can choose", "go version"],
    ["git clean without its dry run", "git clean -fd"],
    ["a dry run that names a file only", "git clean -fd -- -n"],
    ["a question for each file", "git clean -n -i"],
    ["another program for differences", "git diff --ext-diff"],
    ["a filter of the project for differences", "git show --textconv HEAD"],
    ["two files outside of git", "git diff --no-index /dev/null README.md"],
    ["the lines of a file with secrets", "git show --stat --patch HEAD -- .env.local"],
    ["git with its input", "git diff-tree --stdin"],
    ["a test of a place outside", "[ -f /etc/passwd ] && ls"],
    ["a test of a link that leads outside", "test -f src/link.txt"],
    ["a test with a pattern", "[ -f *.md ] && ls"],
    ["a test that reads its words again", "test -v README.md"],
    ["a comparison of numbers", "[ 1 -eq 2 ] || ls"],
    ["a test without its end", "[ -f README.md && ls"],
    ["a check of a file outside", "node --check ../a.js"],
    ["a check of a file that holds secrets", "node --check .env.local"],
    ["a check with a second option", "node --check --require ./src/a.js src/b.js"],
    ["a check of what it is told", "node --check"],
    ["a check of an option", "node --check -e"],
    ["a check with a setting", "NODE_OPTIONS=--require=./a.js node --check src/a.js"],
    ["an order in place of a check", "bash -n -c ls"],
    ["the same without the check", "bash src/a.js"],
    ["a check that runs a part of the text", "ruby -c src/a.js"],
    ["a check with programs of the folder", "python3 -m py_compile src/a.js"],
    ["a pause that is too long", "sleep 31"],
    ["pauses that are too long together", "sleep 20; sleep 11"],
    ["the same in a loop", "for i in 1 2 3 4; do sleep 8; done"],
    ["a pause without an end", "sleep infinity"],
    ["another setting of the shell", "set -a; ls"],
    ["words for the shell itself", "set -- a b"],
    ["a program behind command", "command touch a"],
    ["a sed that writes a file", "sed 's/a/b/w out' README.md"],
    ["a sed that starts a program", "sed 's/a/b/e' README.md"],
    ["a sed that changes the file", "sed -i 's/a/b/' README.md"],
    ["two orders for sed", "sed 's/a/b/;w out' README.md"],
    ["an order for sed that can be a file name", "sed s,a*,b,g README.md"],
    ["a sed that waits for input", "sed 's/a/b/'"],
  ])("does not count %s", (_what, line) =>
    expect(new Set(kindOf(line).split(" + "))).not.toEqual(new Set(["looks"])),
  );

  it.each([
    "for f in src/a.js; do cat src/a.js; done",
    'for f in package.json pyproject.toml Makefile; do if [ -f "$f" ]; then echo "### $f"; sed -n \'1,220p\' "$f"; fi; done',
    "find . -maxdepth 2 -type f | sort && printf '\\n--- files ---\\n' && for f in README.md Makefile; do cat $f; done",
    "if [ -f README.md ]; then head -5 README.md; else echo none; fi",
    "if grep -q x README.md; then echo yes; fi; ls",
    "for f in a b; do head -20 src/$f.js; done | wc -l",
    "(cd src && ls)",
    'for d in src tests; do echo "== $d"; ls $d | head -20; done',
  ])("reads a loop, a choice and brackets as their commands: %s", (line) => {
    expect(new Set(kindOf(line).split(" + "))).toEqual(new Set(["looks"]));
  });

  it("asks when the project's git settings can start a program", () => {
    git("config", "diff.external", "./show");
    expect(kindOf("git diff")).toBe("asks");
    git("config", "--unset", "diff.external");
    git("config", "core.fsmonitor", "./watch");
    expect(kindOf("git status")).toBe("looks");
    git("config", "--unset", "core.fsmonitor");
    writeFileSync(at(".git/commondir"), "../other");
    expect(kindOf("git status")).toBe("asks");
    rmSync(at(".git/commondir"));
  });

  it("keeps git out of a repository inside the project, which has settings of its own", () => {
    const inner = (...args: string[]): void => git("-C", "inner", ...args);
    const started = path.join(base, "started");
    mkdirSync(at("inner"));
    inner("init", "-q");
    writeFileSync(at("inner/.gitattributes"), "*.txt filter=mark");
    writeFileSync(at("inner/one.txt"), "x");
    inner("add", ".");
    inner("commit", "-q", "-m", "x");
    inner("config", "filter.mark.clean", `sh -c 'echo x >> "${started}"; cat'`);
    git("add", "inner");
    const run = (line: string): boolean => {
      rmSync(started, { force: true });
      writeFileSync(at("inner/one.txt"), "y"); // the same size, so git has to read it
      execFileSync("bash", ["-c", line], { cwd: shop.root, stdio: "ignore" });
      return existsSync(started);
    };
    expect(run("git status -s")).toBe(true);
    for (const line of ["git status -s", "git diff --stat", "git diff HEAD"]) {
      const kinds = kindsOfLine(shop, line)!;
      expect(run(withReplacedParts(line, kinds.changes)), line).toBe(false);
    }
    git("reset", "-q", "--", "inner");
    rmSync(at("inner"), { recursive: true });
  });

  it("asks when a file here has a name that reads as an option", () => {
    writeFileSync(at("bin/-n"), "x");
    expect(kindOf("cd bin && cat *")).toBe("asks");
  });

  it("asks when the program lies in the open folder", () => {
    writeFileSync(at("bin/ls"), "x", { mode: 0o755 });
    expect(kindOf("ls", { ...shop, searchPath: `${at("bin")}:/bin` })).toBe("asks");
  });
});

describe("scripts and tools of the project", () => {
  it.each([
    [
      "npm test",
      [
        "npm t",
        "npm run test",
        "CI=1 npm test",
        "timeout 60 npm test",
        "npm test -- --watch=false",
        "npm test -- tests/a.test.js",
        "npm test -- -t 'push the button'",
        "cd packages/cli && npm test",
        "npm --prefix packages/cli test",
      ],
    ],
    [
      "pytest",
      ["pytest tests/test_a.py", "pytest -q", "python3 -m pytest tests/test_a.py", "uv run pytest"],
    ],
    ["vitest", ["npx vitest run tests/a.test.js", "npx vitest", "pnpm exec vitest run"]],
    ["make test", ["make test -j4", "make test V=1"]],
    ["node src/a.js", ["node src/a.js Ada", "node ./src/a.js --name Bob"]],
    // The gate hands on a line of git commands that the sandbox has read by their names alone.
    ["git commands", ["git add", "git commit", "cd packages/cli && git stash"]],
  ])("%s, however it is written", (name, lines) => {
    for (const line of lines) expect(kindOf(line), line).toBe(name);
  });

  it.each([
    ["an option that names a settings file", "npm test -- --config other.js"],
    ["an option that is not on the list", "npm test --script-shell=./src/a.js"],
    ["another variable in front", "NODE_OPTIONS=-r npm test"],
    ["a script that publishes", "npm run ship"],
    ["a word for an act", "npm test deploy"],
    ["a runner that would be downloaded", "npx jest"],
    ["code on the line", "python3 -c 'print(1)'"],
    ["an install", "npm install lodash"],
    ["a git command", "git add src/a.js"],
    ["a git command that rewrites", "git commit --amend -m x"],
  ])("does not count %s", (_what, line) => expect(kindOf(line)).toBe("asks"));

  it("rates npx as the program it starts, and tells it not to download", () => {
    const kinds = kindsOfLine(shop, "npx vitest run")!;
    expect(kinds.ratedLine).toBe("vitest run");
    expect(withReplacedParts("npx vitest run", kinds.changes)).toBe("npx --no-install vitest run");
  });
});

describe("where a yes reaches", () => {
  const given = (line: string, folder = shop): AllowedFamily => {
    const step = kindsOfLine(folder, line)!.steps.find(({ kind }) => kind === "runs");
    if (step?.kind !== "runs") throw new Error(line);
    const { name, yesFor, place, print, runs } = step.family;
    return {
      name,
      place: yesFor,
      ranIn: place,
      print,
      ...(runs === undefined ? {} : { runs: runs.text }),
    };
  };
  const covers = (yes: AllowedFamily, line: string, folder = shop) => {
    const step = kindsOfLine(folder, line)!.steps.find(({ kind }) => kind === "runs");
    return step?.kind === "runs" ? matchFamily([yes], step.family) : "no family";
  };

  it("reaches the folder of the card and what this project's git knows below it", () => {
    const yes = given("npm test");
    expect(covers(yes, "npm test -- --watch=false")).toEqual({ covered: true });
    expect(covers(yes, "cd packages/cli && npm test")).toEqual({ covered: false });
    expect(covers(yes, "cd vendor/tool && npm test")).toEqual({ covered: false });
    expect(covers(given("cd packages/cli && npm test"), "npm test")).toEqual({ covered: false });
  });

  it("belongs to the text of the script, and says what it was", () => {
    const yes = given("npm test");
    writeFileSync(
      at("package.json"),
      packageJson({ test: "node src/b.js", build: "tsc", ship: "npm publish" }),
    );
    expect(covers(yes, "npm test")).toEqual({ covered: false, changedFrom: "vitest run" });
    writeFileSync(
      at("package.json"),
      JSON.stringify({
        ...JSON.parse(packageJson({ test: "vitest run", build: "tsc", ship: "npm publish" })),
        dependencies: { a: "1" },
      }),
    );
    expect(covers(yes, "npm test")).toEqual({ covered: true });
  });

  it("is none to another text in a package below it, committed or not", () => {
    const yes = given("npm test");
    const file = "packages/cli/package.json";
    writeFileSync(
      at(file),
      JSON.stringify({ name: "@shop/cli", scripts: { test: "node other.js" } }),
    );
    expect(covers(yes, "cd packages/cli && npm test")).toEqual({ covered: false });
    git("checkout", "--", file);
    expect(covers(yes, "cd packages/cli && npm test")).toEqual({ covered: false });
  });

  it("belongs to the project folder when the home folder is open", () => {
    const yes = given("cd work/shop && npm test", home);
    expect(covers(yes, "npm --prefix work/shop test", home)).toEqual({ covered: true });
    mkdirSync(path.join(home.root, "work", "other"), { recursive: true });
    writeFileSync(
      path.join(home.root, "work", "other", "package.json"),
      packageJson({ test: "vitest run" }),
    );
    expect(covers(yes, "cd work/other && npm test", home)).toEqual({ covered: false });
    expect(objectionToPlace(yes.place, home.root)).toBeDefined();
    expect(nameOfFolder(home, yes.place)).toBe("work/shop");
  });
});

describe("edits, new files and renames", () => {
  it.each(["src/new.js", "package.json", ".gitignore", "docs/deep/new.md"])(
    "may cover %s",
    (file) => expect(objectionToEdit(shop, at(file))).toBeUndefined(),
  );
  it.each([
    "AGENTS.md",
    "src/CLAUDE.md",
    ".npmrc",
    ".github/workflows/ci.yml",
    ".vscode/tasks.json",
    "node_modules/a/index.js",
    "../other.txt",
  ])("asks about %s", (file) =>
    expect(objectionToEdit(shop, path.resolve(shop.root, file))).toBeDefined(),
  );

  it("counts what the shell makes, and no change to a file that is there", () => {
    for (const line of [
      "touch src/c.js",
      "mkdir -p src/new",
      "cp src/a.js src/c.js",
      "mv src/a.js src/c.js",
    ])
      expect(kindOf(line), line).toBe("makes");
    expect(kindOf("echo hi > notes.txt")).toBe("makes + looks");
    for (const line of [
      "echo hi > README.md",
      "cp src/a.js src/b.js",
      "sed -i s/x/y/ src/a.js",
      "touch AGENTS.md",
      "cp src/a.js src/a.txt",
    ])
      expect(kindOf(line), line).toContain("asks");
  });

  it("names the folder of the card in the home folder, and leaves the home folder itself out", () => {
    const picture = path.join(home.root, "Pictures", "one.jpg");
    expect(objectionToEdit(home, picture)).toBeUndefined();
    expect(nameOfFolder(home, folderOfEdits(home, picture))).toBe("Pictures");
    expect(nameOfFolder(home, folderOfEdits(home, at("src/a.js")))).toBe("work/shop");
    expect(objectionToEdit(home, path.join(home.root, "list.txt"))).toBeDefined();
    expect(objectionToEdit(home, path.join(home.root, "Library", "a.txt"))).toBeDefined();
    expect(objectionToMove(home, "Pictures/one.jpg", "Pictures/two.jpg")).toBeUndefined();
    expect(objectionToMove(home, "Pictures/one.jpg", "Pictures/one.png")).toBeDefined();
  });
});

describe("the reason on the card", () => {
  const always = (line: string, factor: string): string | undefined =>
    whyAlwaysAsked(shop, line, factor, kindsOfLine(shop, line));

  it("does not name the program alone where the line does more", () => {
    for (const line of [
      "python3 - <<'X'\nprint(1)\nX\nmv src /tmp/away",
      "python3 - <<'X' > src/a.js\nprint(1)\nX",
      "python3 import.py <<'X'\n1,2\nX",
      "python3 - <<X\n$(cat a.txt)\nX",
      "python3 - <<'X' && node migrate.js\nprint(1)\nX",
    ])
      expect(always(line, "opaque_or_egress_shape"), line).not.toContain(
        "stands in the line itself",
      );
    const line = "node -e 'console.log(1)' && mv src/a.js src/z.js";
    expect(whyAsked(line, "opaque_or_egress_shape", kindsOfLine(shop, line))).not.toContain(
      "small program",
    );
  });

  it("says that a program stands in the line itself", () => {
    expect(always("node - <<'X'\nconsole.log(1)\nX", "opaque_or_egress_shape")).toBe(
      "the program that node runs stands in the line itself, and Omega does not check what it does",
    );
    const line = "node -e 'console.log(1)'";
    expect(whyAsked(line, "opaque_or_egress_shape", kindsOfLine(shop, line))).toBe(
      "this runs a small program that stands in the line itself, and Omega does not check what it does",
    );
  });
});

describe("why a line is asked about each time", () => {
  const why = (line: string, factor?: string): string | undefined =>
    whyAlwaysAsked(shop, line, factor, kindsOfLine(shop, line));
  it.each([
    ["npm publish", undefined, "this publishes something (publish)"],
    ["git push origin main", "git_push", "this sends your code away"],
    ["kubectl get pods", undefined, "this can change things on another computer (kubectl)"],
    ["docker build .", undefined, "this works where Omega cannot hold it back (docker)"],
    ["cat ../a.txt", "outside_workspace_path", "this is outside shop"],
    ["cd src && cat link.txt", undefined, "this is outside shop"],
    ["cat .env.local", undefined, "this names a file that holds secrets"],
    [
      "curl http://localhost:3000/",
      "network_fetch",
      "this address is on this computer (localhost)",
    ],
    ["curl http://192.168.1.4/", "network_fetch", "this address is inside your own network"],
    ["while :; do cat a; done", undefined, "Omega cannot read everything this line will run"],
    [
      "if curl -fsS http://localhost:3000/; then echo up; else echo down; fi",
      "network_fetch",
      "this address is on this computer (localhost)",
    ],
    ["for f in a b; do npm publish; done", undefined, "this publishes something (publish)"],
    [
      "npm install lodash",
      undefined,
      "this installs packages, and what they bring can run on this computer",
    ],
    ["ssh server reboot", "host_power_control", "this can change things on another computer (ssh)"],
    ["touch ../outside.txt", undefined, "this is outside shop"],
  ])("%s", (line, factor, text) => expect(why(line, factor)).toBe(text));

  it.each(["python3 -c 'print(1)'", "tar czf a.tgz src", "curl https://example.com/"])(
    "says nothing about %s",
    (line) => expect(why(line)).toBeUndefined(),
  );
});
