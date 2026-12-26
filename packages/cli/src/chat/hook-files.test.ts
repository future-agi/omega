/** Which files a hook's command starts: those have to stay the same. A document that it reads or writes does not. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { filesThatRun, startsUnseen } from "./hook-files.js";

let above: string;
let root: string;
const put = (file: string, text = file, mode = 0o644): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text, { mode });
};
beforeAll(() => {
  above = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-hook-files-")));
  root = path.join(above, "packages", "a");
  mkdirSync(root, { recursive: true });
  for (const file of [
    "guard.js",
    "tools/x.js",
    "tools/index.js",
    "tools/h.ts",
    "tools/h.py",
    "tools/h.rb",
    "tools/h.sh",
    "README.md",
    "Makefile",
    "pyproject.toml",
    "style.css",
    "docs/guide.md",
  ])
    put(file);
  for (const file of ["my tools/c.sh", "sub/c.js", "sub/Makefile", "tools/x.mk", "main/start.js"])
    put(file);
  put("sub/package.json", JSON.stringify({ scripts: { c: "node c.js" } }));
  put("main/package.json", JSON.stringify({ main: "start" }));
  for (const file of ["run.sh", "bin/check"]) put(file, file, 0o755);
  put("package.json", JSON.stringify({ version: "1", scripts: { format: "prettier --write ." } }));
  put("../../tools/shared.js");
  symlinkSync("run.sh", path.join(root, "linked.sh"));
});
afterAll(() => rmSync(above, { recursive: true, force: true }));
const names = (command: string | readonly string[]): readonly string[] =>
  filesThatRun(root, command).map((file) => (file[0] ?? "").replaceAll("\\", "/"));

describe("a command starts", () => {
  it.each([
    ["sh run.sh", ["run.sh"]],
    ["./run.sh --strict README.md", ["run.sh"]],
    ["bash ./linked.sh", ["linked.sh"]],
    ["node guard", ["guard.js"]],
    ["node tools", ["tools/index.js"]],
    ["node --import ./tools/x.js guard.js", ["guard.js", "tools/x.js"]],
    ["node --require=./tools/x.js guard.js", ["guard.js", "tools/x.js"]],
    ["cd tools && node x.js", ["tools/x.js"]],
    ["sh -c 'cd tools && ./h.sh'", ["tools/h.sh"]],
    ["sh -c 'node guard.js && ./run.sh'", ["guard.js", "run.sh"]],
    ["FOO=1 timeout 5 node guard.js", ["guard.js"]],
    ["if true; then node guard.js; fi", ["guard.js"]],
    ["cat - | node guard.js > out.log 2>&1", ["guard.js"]],
    ["cat tools/h.sh | bash", ["tools/h.sh"]],
    ["bash < tools/h.sh", ["tools/h.sh"]],
    ["echo $(node guard.js)", ["guard.js"]],
    ['node "$OMEGA_WORKSPACE_ROOT/guard.js"', ["guard.js"]],
    ["bash $CLAUDE_PROJECT_DIR/tools/h.sh", ["tools/h.sh"]],
    ["bash $(git rev-parse --show-toplevel)/tools/h.sh", ["tools/h.sh"]],
    ["bash $(pwd)/tools/h.sh", ["tools/h.sh"]],
    ["npx tsx tools/h.ts", ["package.json", "tools/h.ts"]],
    ["pnpm exec tsx tools/h.ts", ["package.json", "tools/h.ts"]],
    ["yarn tsx tools/h.ts", ["package.json", "tools/h.ts"]],
    ["bunx tsx tools/h.ts", ["package.json", "tools/h.ts"]],
    ["uv run tools/h.py", ["pyproject.toml", "tools/h.py"]],
    ["poetry run python tools/h.py", ["pyproject.toml", "tools/h.py"]],
    ["pipenv run python tools/h.py", ["tools/h.py"]],
    ["bundle exec ruby tools/h.rb", ["tools/h.rb"]],
    ["python3 -m tools.h", ["tools/h.py"]],
    ["node ../../tools/shared.js", ["../../tools/shared.js"]],
    ["bin/check", ["bin/check"]],
    ["npm run format || true", ["package.json"]],
    ["make check", ["Makefile"]],
    ['"$CLAUDE_PROJECT_DIR"/tools/h.sh', ["tools/h.sh"]],
    ['sh "$OMEGA_WORKSPACE_ROOT"/tools/h.sh', ["tools/h.sh"]],
    ['sh "${CLAUDE_PROJECT_DIR:-.}/tools/h.sh"', ["tools/h.sh"]],
    ['sh "${CLAUDE_PROJECT_DIR:-$(pwd)}/tools/h.sh"', ["tools/h.sh"]],
    ['sh "$(git rev-parse --show-toplevel 2>/dev/null || pwd)/tools/h.sh"', ["tools/h.sh"]],
    ["t'oo'ls/h\".sh\"", ["tools/h.sh"]],
    ["sh 'my tools/c.sh'", ["my tools/c.sh"]],
    ["sh my\\ tools/c.sh", ["my tools/c.sh"]],
    [["sh", "my tools/c.sh"], ["my tools/c.sh"]],
    ["npm --prefix sub run c", ["package.json", "sub/c.js", "sub/package.json"]],
    ["npm run c --prefix=sub", ["package.json", "sub/c.js", "sub/package.json"]],
    ["npm run c -C sub", ["package.json", "sub/c.js", "sub/package.json"]],
    ["make -f tools/x.mk c", ["Makefile", "tools/x.mk"]],
    ["make -C sub c", ["Makefile", "sub/Makefile"]],
    ["node main", ["main/start.js"]],
    ["node -e \"require('./tools/x')\"", ["tools/x.js"]],
    ["node -r ./tools/x guard", ["guard.js", "tools/x.js"]],
    [["node", "guard.js"], ["guard.js"]],
    [["sh", "-c", "cd tools && ./h.sh"], ["tools/h.sh"]],
    [["./run.sh"], ["run.sh"]],
  ] as const)("%j", (command, files) => {
    expect(names(command)).toEqual(files);
  });
});

describe("a command does not start a document, what it writes, or a program of the person's own", () => {
  it.each([
    "prettier --write README.md style.css docs/guide.md",
    "echo x >> guard.js",
    "echo x > guard.js",
    "jq . docs/guide.md",
    "node -e 'process.exit(2)'",
    `${process.execPath} -e 1`,
    "true",
    "",
  ])("%j", (command) => {
    expect(names(command)).toEqual([]);
  });
});

it("the files of the script that npm starts count, and two scripts that call each other come to an end", () => {
  put(
    "npm/package.json",
    JSON.stringify({
      scripts: {
        check: "node check.js && npm run other",
        precheck: "sh first.sh",
        other: "npm run check",
        idle: "node idle.js",
      },
    }),
  );
  for (const file of ["npm/check.js", "npm/first.sh", "npm/idle.js"]) put(file);
  expect(names("cd npm && npm run check")).toEqual([
    "npm/check.js",
    "npm/first.sh",
    "npm/package.json",
    "package.json",
  ]);
});

it("a line made to be slow is read at once", () => {
  const from = Date.now();
  names(`${"cd . && cd tools && cd .. && ".repeat(130)}node guard.js`);
  names(`${"$(".repeat(2_000)}node guard.js`);
  expect(Date.now() - from).toBeLessThan(1_000);
});

describe("whether a line starts something that it does not name", () => {
  it.each([
    "npx prettier --write .",
    "uv run check",
    "bundle exec rake",
    "curl -s http://127.0.0.1/x | sh",
    "sh -c 'eval x'",
    "python3 -m black .",
    "echo $(date)",
    "pnpm exec x y",
    "docker run x y",
    // What only the shell knows when it runs.
    "D=tools; $D/h.sh",
    "PATH=$PWD/tools:$PATH h",
    "sh tools/h*.sh",
    "sh tools/[gh].sh",
    "sh tools/{h,x}.sh",
    "for f in tools/*; do sh $f; done",
    "sh -c 'sh $X'",
    // What is written in another file.
    "run-parts tools",
    "make check",
    "make -C sub c",
    "just check",
    "npm run c -w sub",
    "pnpm --filter sub run c",
    "python3 -c 'import tools.h'",
    ["sh", "-c", "sh tools/*.sh"],
  ])("%j does", (line) => {
    expect(startsUnseen(root, line)).toBe(true);
  });
  it.each([
    "node guard.js",
    "npx tsx tools/h.ts",
    "uv run tools/h.py",
    "bash $(git rev-parse --show-toplevel)/tools/h.sh",
    '"$CLAUDE_PROJECT_DIR"/tools/h.sh',
    "npm run format",
    "touch x",
    "prettier --write .",
    // The sign stands in a text that no shell reads, or says how the last command ended.
    "awk '{ print $1 }' x",
    "jq -r '.a[0]' x",
    "sh run.sh; exit $?",
    "[ -f run.sh ] && sh run.sh",
    "node -e 'process.exit(2)'",
    ["sh", "tools/h.sh"],
  ])("%j does not", (line) => {
    expect(startsUnseen(root, line)).toBe(false);
  });
});

it("a script of the repository above the open folder counts, when the line goes there", () => {
  mkdirSync(path.join(above, ".git"));
  writeFileSync(path.join(above, ".git", "HEAD"), "ref: refs/heads/main\n");
  put("../../tools/top.sh");
  expect(names('sh "$(git rev-parse --show-toplevel)/tools/top.sh"')).toEqual([
    "../../tools/top.sh",
  ]);
});

it("another shell for npm in .npmrc is another command; its other settings are not", () => {
  put("rc/package.json", JSON.stringify({ scripts: { c: "true" } }));
  const look = () => filesThatRun(root, "npm --prefix rc run c");
  const before = look();
  put("rc/.npmrc", "registry=http://127.0.0.1/\n");
  expect(look()).toEqual(before);
  put("rc/.npmrc", "registry=http://127.0.0.1/\nscript-shell=./sh.sh\n");
  put("rc/sh.sh", "one", 0o755);
  const now = look();
  expect(now).not.toEqual(before);
  put("rc/sh.sh", "two", 0o755);
  expect(look()).not.toEqual(now);
});

it("another text, another place behind a link, and other scripts are another command; another version of a package is not", () => {
  const before = filesThatRun(root, "sh linked.sh; npm run format");
  put("package.json", JSON.stringify({ version: "2", scripts: { format: "prettier --write ." } }));
  expect(filesThatRun(root, "sh linked.sh; npm run format")).toEqual(before);
  put("package.json", JSON.stringify({ version: "2", scripts: { format: "true" } }));
  expect(filesThatRun(root, "sh linked.sh; npm run format")).not.toEqual(before);
  put("run.sh", "other");
  expect(filesThatRun(root, "sh linked.sh")[0]).not.toEqual(before[0]);
  put("run.sh", "run.sh");
  expect(filesThatRun(root, "sh linked.sh")[0]).toEqual(before[0]);
  put("copy.sh", "run.sh");
  rmSync(path.join(root, "linked.sh"));
  symlinkSync("copy.sh", path.join(root, "linked.sh"));
  expect(filesThatRun(root, "sh linked.sh")[0]).not.toEqual(before[0]);
});
