import { spawnSync } from "node:child_process";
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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

// `git clean` and `git restore` leave the protected files alone when they stand in a line by themselves. In any other line nobody can
// add the words for that, so there they do not run.
let root: string;
const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
const FILES = [".env", "secrets/k", "deep/.ssh/id", "new.txt"];
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-git-wrapped-")));
  git("init", "-q");
  git("config", "user.name", "n");
  git("config", "user.email", "a@b.c");
  writeFileSync(path.join(root, "a.txt"), "one\n");
  writeFileSync(path.join(root, ".env"), "A=1\n");
  git("add", "-A");
  git("commit", "-qm", "one");
  writeFileSync(path.join(root, "a.txt"), "mine\n");
  for (const file of FILES) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "mine\n");
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sandbox = (asks = true): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root,
    confineShell: "off",
    antiLeak: {
      forbiddenPaths: [".git", ".env", "secrets"],
      forbiddenNames: [".ssh"],
      ...(asks ? { [Symbol.for("omega.sandbox.git-work")]: true } : {}),
    },
  });
const shell = (line: string) => ({ command: "bash", args: ["-lc", line] });
const refusalOf = async (line: string, asks = true): Promise<string | undefined> =>
  (await sandbox(asks).inspectCommand(shell(line))).refusal;

const LINES = [
  (one: string) => `env ${one}`,
  (one: string) => `env A=1 ${one}`,
  (one: string) => `command ${one}`,
  (one: string) => `timeout 5 ${one}`,
  (one: string) => `nice -n 5 ${one}`,
  (one: string) => `xargs ${one} < /dev/null`,
  (one: string) => `{ ${one}; }`,
  (one: string) => `! ${one}`,
  (one: string) => `if true; then ${one}; fi`,
  (one: string) => `for i in 1; do ${one}; done`,
  (one: string) => `x() { ${one}; }; x`,
  (one: string) => `bash -c '${one}'`,
  (one: string) => `sh -c "${one}"`,
  (one: string) => `eval '${one}'`,
  (one: string) => `find . -maxdepth 0 -exec ${one} \\;`,
];

describe("git clean and git restore in a line around them", () => {
  it.each(["git clean -fdx", "git -C . clean -fd", "git restore ."])(
    "%s",
    async (one) => {
      for (const line of [...LINES.map((around) => around(one)), "echo -fdx | xargs git clean"]) {
        expect(await refusalOf(line), line).toMatch(
          /git (?:clean|restore) changes files here, and this sandbox protects some of them\)\. To run it, write the git commands out/,
        );
        await expect(sandbox().run(shell(line)), line).rejects.toThrow("changes files here");
      }
      expect(FILES.filter((file) => !existsSync(path.join(root, file)))).toEqual([]);
      expect(readFileSync(path.join(root, ".env"), "utf8")).toBe("mine\n");
    },
    60_000,
  );

  it("nor does a dry run that gets words from somewhere else", async () => {
    for (const line of [
      "echo --no-dry-run | xargs git clean -n -fdx",
      "o='--no-dry-run -f'; if true; then git clean -n $o -fd; fi",
      'env git clean -n "$MORE"',
      "X='--no-dry-run -fdx'; git clean --dry-run $X",
      "xargs -a words git clean --dry-run",
      "find . -maxdepth 1 -exec git clean -n {} +",
      "env git clean -n *",
    ])
      expect(await refusalOf(line), line).toContain("git clean changes files here");
  });

  it("nor does git checkout-index over every file, and the model reads what works", async () => {
    for (const line of [
      "git checkout-index -a -f",
      "git checkout-index -fa",
      "git -C . checkout-index --all --force",
      "git ls-files | git checkout-index --stdin -f",
      "git ls-files | xargs git checkout-index -f",
      "git checkout-index -f $FILES",
      "git checkout-index -f *",
      "env git checkout-index -af",
    ]) {
      expect(await refusalOf(line), line).toContain("`git restore .` in a call of its own");
      await expect(sandbox().run(shell(line)), line).rejects.toThrow("git checkout-index");
    }
    expect(readFileSync(path.join(root, ".env"), "utf8")).toBe("mine\n");
    expect(await refusalOf("git checkout-index -f .env")).toContain(".env");
    for (const line of [
      "git checkout-index -f a.txt",
      "git checkout-index -a",
      "git checkout-index -a -f --prefix=copy/",
    ])
      expect(await refusalOf(line), line).toBeUndefined();
  }, 60_000);

  it("goes on as before in a repository below, such as a submodule or a worktree", async () => {
    git("worktree", "add", "-q", "-b", "side", path.join(root, "side"));
    for (const line of [
      "cd side && git restore a.txt",
      "git -C side restore a.txt",
      "cd side && git clean -fd",
      "env git -C side clean -fd",
    ])
      expect(await refusalOf(line), line).toBeUndefined();
  });

  it("what only shows is not refused there, and neither is a line where nobody is asked", async () => {
    const shows = LINES.map((around) => around("git clean -nd")).filter(
      (line) => !/^xargs/.test(line),
    );
    for (const line of shows) expect(await refusalOf(line), line).toBeUndefined();
    for (const line of [
      "git clean -n | wc -l",
      "git clean -nd | head",
      "git clean -n && git status",
    ])
      expect(await sandbox().inspectCommand(shell(line)), line).toMatchObject({ unresolved: [] });
    for (const one of ["git clean -fdx", "git restore ."])
      expect(await refusalOf(`env ${one}`, false), one).toBeUndefined();
  });
});
