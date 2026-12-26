import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyHardenedCommandRisk } from "./sandbox-command-risk.js";
import { gitWorkOf } from "./sandbox-git-work.js";
import { LocalSandbox } from "./sandbox.js";
import { gitCleanDeletes } from "./shell-line-git-writes.js";

// Real git in a repository made for each test. Nothing reaches a network.
let root: string;
let home: string;
const env = (): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" });
const git = (...args: string[]): string =>
  spawnSync("git", args, { cwd: root, encoding: "utf8", env: env() }).stdout.trim();
const write = (file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const subject = (): string => git("log", "-1", "--format=%s");
const readme = (): string => readFileSync(path.join(root, "README.md"), "utf8");
const staged = (): string[] => git("diff", "--cached", "--name-only").split("\n");

beforeAll(() => {
  const top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-git-work-")));
  home = path.join(top, "home");
  root = path.join(top, "my app");
  mkdirSync(home);
  writeFileSync(path.join(home, ".gitconfig"), "[user]\nname = Ada\nemail = ada@example.com\n");
});
afterAll(() => rmSync(path.dirname(root), { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
  git("init", "-q", "-b", "main");
  write("README.md", "one\n");
  write("sub/note.txt", "note\n");
  write(".gitignore", ".env\n");
  write(".env", "A=1\n");
  git("add", ".");
  git("commit", "-qm", "first");
  git("switch", "-qc", "other");
  write("other.txt", "other\n");
  git("add", ".");
  git("commit", "-qm", "of the other branch");
  git("switch", "-q", "main");
  write("README.md", "one\ntwo\n");
  write("new.txt", "new\n");
}, 30_000);

/** The files that are read without a question, by their way from the top; undefined when that is not known. */
type Reads = (root: string) => ((file: string) => "starts" | "tells" | undefined) | undefined;
const sandbox = (
  handsOn: boolean | ((file: string) => boolean) = true,
  reads?: Reads,
): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root,
    confineShell: "off",
    env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
    antiLeak: {
      forbiddenPaths: [".git", ".env", "secrets", ".config/gcloud"],
      forbiddenNames: [".ssh"],
      ...(handsOn === false ? {} : { [Symbol.for("omega.sandbox.git-work")]: handsOn }),
      ...(reads === undefined ? {} : { [Symbol.for("omega.sandbox.git-reads")]: reads }),
    },
  });
const shell = (line: string) => ({ command: "bash", args: ["-lc", line] });
const detailsOf = async (line: string): Promise<string[]> =>
  (await sandbox().inspectCommand(shell(line))).unresolved.map(({ detail }) => detail);
const saysOf = async (line: string): Promise<string[]> =>
  (await detailsOf(line)).flatMap((text) => (text.startsWith("git: ") ? [text.slice(5)] : []));
const leavesOf = async (line: string): Promise<string[]> =>
  (await detailsOf(line)).flatMap((text) =>
    text.startsWith("git leaves out: ") ? [text.slice(16)] : [],
  );
const refusalOf = async (line: string): Promise<string | undefined> =>
  (await sandbox().inspectCommand(shell(line))).refusal;

describe("git commands of an ordinary day", () => {
  const branch = (): string => git("branch", "--show-current");
  it.each<[string, () => unknown, unknown]>([
    ["git add -A && git commit -m 'a change'", subject, "a change"],
    ["git add *.txt && git commit -m texts", subject, "texts"],
    [
      "cd sub && git add -A .. && git commit -q -m 'from below' && git log --oneline | head -3",
      subject,
      "from below",
    ],
    [
      "git commit -am \"$(cat <<'EOF'\nA long message\n\nwith `code`, $HOME and it's\nEOF\n)\"",
      () => git("log", "-1", "--format=%B"),
      "A long message\n\nwith `code`, $HOME and it's",
    ],
    ["git commit -a -q -F - <<'EOF'\nFrom a text\n\nmore\nEOF", subject, "From a text"],
    ["git switch -c feature/x", branch, "feature/x"],
    ["git checkout -b feature/y 2>&1 | tail -1", branch, "feature/y"],
    ["git remote add a https://example.com/a && git remote rename a b", () => git("remote"), "b"],
    ["git tag v1", () => git("tag"), "v1"],
    [
      "git add -A && git restore --staged new.txt && git reset -q README.md",
      () => git("diff", "--cached", "--name-only"),
      "",
    ],
    [
      "git add -A && git reset -q HEAD -- new.txt README.md",
      () => git("diff", "--cached", "--name-only"),
      "",
    ],
    ["git add new.txt && git reset", () => git("diff", "--cached", "--name-only"), ""],
    ["git checkout -q -b next HEAD", branch, "next"],
    ["git switch -c next main", branch, "next"],
    ["git checkout -b next main", branch, "next"],
    ["git restore README.md", readme, "one\n"],
    ["git config user.name Bea", () => git("config", "--local", "user.name"), "Bea"],
    ["git remote add origin https://example.com/a/b.git", () => git("remote"), "origin"],
  ])("runs once somebody was asked: %s", async (line, now, wanted) => {
    const [first] = await detailsOf(line);
    expect(first).toMatch(/^git changes this repository: git \w/);
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(now()).toBe(wanted);
  });

  it.each([["git"], ["git", "frob"], ["git", "frob", "x"], ["git", "--version"]])(
    "leaves a call it does not know as it was: %s %s %s",
    (...argv) => {
      expect(gitWorkOf(argv, root, root)).toBeUndefined();
    },
  );

  it("runs a program between them as before, and stops where the line stops", async () => {
    const line =
      "echo tested && git commit -qam 'after the test'; false && git tag never; git tag last";
    expect(await detailsOf(line)).toContain("git changes this repository: git commit, git tag");
    const result = await sandbox().run(shell(line));
    expect(result).toMatchObject({ exitCode: 0, stdout: "tested\n" });
    expect([subject(), git("tag")]).toEqual(["after the test", "last"]);
  });

  it.each<[string, readonly string[]]>([
    ["git add packages/api/x.ts", ["packages/api/x.ts"]],
    ["cd packages/api && git add x.ts", ["packages/api/x.ts"]],
    ["git add packages/api/x.ts packages/api/y.js", ["packages/api/x.ts", "packages/api/y.js"]],
    ["git add packages/api/*.ts", ["packages/api/x.ts"]],
    ["git add 'packages/api/*.ts' README.md", ["README.md", "packages/api/x.ts"]],
    ["git add packages/api/x.ts packages/api/deep", ["packages/api/deep/z", "packages/api/x.ts"]],
    ["git add packages/api", ["packages/api/deep/z", "packages/api/x.ts", "packages/api/y.js"]],
    ["cd packages && git add .", ["packages/api/deep/z", "packages/api/x.ts", "packages/api/y.js"]],
    ["npm --version && git add packages/api/x.ts", ["packages/api/x.ts"]],
  ])("takes new files in a folder that is new as a whole: %s", async (line, files) => {
    write(".gitignore", "");
    for (const file of ["x.ts", "y.js", "deep/z"]) write(`packages/api/${file}`, "new\n");
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(staged()).toEqual(files);
  });

  it.each([
    "git add 'app/[id]/page.tsx'",
    "git add app/[id]/page.tsx",
    "git add 'app/[id]'",
    "cd app && git add ./[id]/page.tsx",
  ])("takes a file with brackets in its name: %s", async (line) => {
    write(".gitignore", "");
    write("app/[id]/page.tsx", "new\n");
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(staged()).toEqual(["app/[id]/page.tsx"]);
  });

  it.each([
    "cd sub && git add :/",
    "cd sub && git add ':/*'",
    "git -C sub add ':(top)'",
    "cd sub && git add ':!x'",
    "cd sub && git add ':(top,glob)**'",
    "git add '[.]env'",
    "git add '?env' ':!x'",
    "git add ':!x'",
    "git add ':(top)*'",
    "git add '[s]ecrets/key'",
    "cd .config && git add '*'",
    "git add '.config/*'",
    "git add .config/nvim '.config/*'",
  ])("leaves the protected files out, whatever a word means to git: %s", async (line) => {
    write(".gitignore", "");
    // Windows has no files with these two names.
    const odd = process.platform === "win32" ? [] : ["?env", ":!x"];
    for (const file of [...odd, "[.]env", "secrets/key", "sub/.ssh/id", "sub/new.txt"])
      write(file, "made up\n");
    for (const file of ["gcloud/creds", "nvim/init.lua"]) write(`.config/${file}`, "made up\n");
    await sandbox()
      .run(shell(line))
      .catch(() => undefined);
    const taken = staged().filter((file) =>
      /^(?:\.env|secrets\/|\.config\/gcloud)|\.ssh/.test(file),
    );
    expect(taken).toEqual([]);
  });

  it("asks for the names where a pattern or a folder beside them would take a protected file", async () => {
    write("packages/api/x.ts", "new\n");
    write("packages/api/.ssh/id", "made up\n");
    for (const line of ["git add packages/api/*", "git add packages/api/x.ts packages/api/.ssh/.."])
      expect(await refusalOf(line)).toMatch(/Name the files one by one|protected path/);
    expect((await sandbox().run(shell("git add packages"))).exitCode).toBe(0);
    expect(staged()).toEqual(["packages/api/x.ts"]);
  });

  it("hands the exit code of git on to the next part", async () => {
    const line = 'git add nothing-here 2>/dev/null; echo "exit=$?"';
    expect((await sandbox().run(shell(line))).stdout).toBe("exit=128\n");
  });

  it("does not take a line break behind && for the end of a command", async () => {
    const line = "false &&\ngit commit -qam never\necho done |\n  cat";
    expect((await sandbox().run(shell(line))).stdout).toBe("done\n");
    expect(subject()).toBe("first");
  });

  it("makes a repository where there is none", async () => {
    rmSync(path.join(root, ".git"), { recursive: true });
    const line = "git init -q -b main && git add README.md && git commit -qm start";
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(subject()).toBe("start");
  });
});

describe("a protected file", () => {
  it.each([
    "git add -A",
    "git add .",
    "cd sub && git add --all",
    "git add './*' .",
    "git add -f .",
  ])("stays out of git, and the result says so: %s", async (line) => {
    write(".gitignore", "");
    write("sub/.ssh/id", "made up\n");
    const { exitCode, stderr } = await sandbox().run(shell(line));
    expect(exitCode).toBe(0);
    expect(stderr).toContain('omega: ".env" stays out of git here, because it is protected.');
    expect(staged()).toContain("new.txt");
    expect(staged().filter((file) => /\.env|\.ssh/.test(file))).toEqual([]);
  });

  it.each(["git add new.txt", "git add sub README.md", "git add nothere", "git commit -am x"])(
    "is no word of the result where nothing would have taken it: %s",
    async (line) => {
      write(".gitignore", "");
      expect((await sandbox().run(shell(line))).stderr).not.toContain("omega:");
    },
  );

  it("stays where it is when the folder is cleaned", async () => {
    const line = "git clean -fdx -e sub";
    expect(await saysOf(line)).toEqual(["this can lose new.txt, which is in no commit"]);
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(existsSync(path.join(root, "new.txt"))).toBe(false);
    expect(existsSync(path.join(root, ".env"))).toBe(true);
  });

  describe("stays when `git clean` runs, and nothing goes that git alone leaves", () => {
    // On Windows the protected names count in every folder.
    const PROTECTED =
      process.platform === "win32"
        ? /(?:^|\/)(?:\.ssh|\.env|secrets)(?:\/|$)/
        : /(?:^|\/)\.ssh\/|^(?:\.env|secrets)(?:\/|$)/;
    const FILES = [
      ".env",
      ".npmrc",
      ".ssh/id",
      "secrets/k",
      "src/secrets/code.ts",
      "deep/down/x",
      "deep/.ssh/id",
      "deploy/.env",
      "deploy/.ssh/id",
      "new.txt",
      "two words/[id] é.txt",
      "app.log",
      "build/o",
      "sub/n.txt",
      "sub/s.log",
      "nested/loose.txt",
      "nested/s.log",
    ];
    const make = (): void => {
      write(".gitignore", ".env\n*.log\nbuild/\nid\nk\n!secrets/.gitkeep\n");
      git("commit", "-qam", "more that is ignored");
      mkdirSync(path.join(root, "nested"));
      git("-C", "nested", "init", "-q");
      for (const file of FILES) write(file, "x\n");
    };
    const there = (): string[] => FILES.filter((file) => existsSync(path.join(root, file)));
    /** What Omega leaves, what `-n` shows, and what git alone leaves in the same project. */
    const compare = async (line: string) => {
      for (const file of FILES) write(file, "x\n");
      const shown = (await sandbox().run(shell(line.replace("clean", "clean -n")))).stdout;
      expect(there(), line).toEqual(FILES);
      const { stdout } = await sandbox().run(shell(line));
      const left = there();
      for (const file of FILES) write(file, "x\n");
      spawnSync("bash", ["-c", line], { cwd: root, env: env() });
      const alone = there();
      const kept = FILES.filter((file) => PROTECTED.test(file));
      expect(
        kept.filter((file) => !left.includes(file)),
        line,
      ).toEqual([]);
      expect(
        alone.filter((file) => !left.includes(file)),
        line,
      ).toEqual([]);
      expect(
        left.filter((file) => !alone.includes(file) && !PROTECTED.test(file)),
        line,
      ).toEqual([]);
      if (/ -f/.test(line) && !/ -[qni]\b/.test(line))
        expect(shown.replaceAll("Would remove", "Removing"), line).toBe(stdout);
    };
    const flags = ["-f", "-d", "-x", "-q", "-n", "-e '*.txt'"];
    const sets = flags.reduce<string[][]>(
      (all, one) => [...all, ...all.map((set) => [...set, one])],
      [[]],
    );

    it("with every set of its flags", async () => {
      make();
      for (const set of sets) await compare(["git clean", ...set].join(" "));
    }, 180_000);

    it.each([
      "git clean -ff",
      "git clean -ffdx",
      "git clean -fd .",
      "git clean -fdx deep",
      "git clean -f deep build",
      "git clean -f new.txt",
      "git clean -f deploy/.env",
      "git clean -fd 'two words'",
      "git clean -f '*.txt'",
      "git clean -fd :/",
      "git clean -fd nested",
      "git clean -fdx -e build -e '.e*'",
      "cd sub && git clean -fdx",
      "cd deep && git clean -fdx",
      "git clean -i",
      "echo c | git clean -id",
    ])("%s", async (line) => {
      make();
      await compare(line);
    });

    it("asks for all that deletes, and not for what only shows", async () => {
      for (const line of [
        "git clean -n",
        "git clean -nd",
        "git clean -nfdx",
        "git clean -n -e x",
        "git clean --dry-run",
        "git clean --dry-run -fd deep",
        "git clean -d --dry-run --quiet --exclude x",
        "git -C sub clean --dry-run",
      ]) {
        const { refusal, unresolved } = await sandbox().inspectCommand(shell(line));
        expect([refusal, unresolved], line).toEqual([undefined, []]);
        expect(gitCleanDeletes(line.split("clean ")[1]!.split(" ")), line).toBe(false);
      }
      for (const line of ["git clean --force -d", "git -C sub clean --quiet --exclude x -f"])
        expect((await detailsOf(line)).filter((text) => !text.startsWith("git"))).toEqual([]);
      for (const line of ["git clean -fd", "git clean -i", "echo c | git clean -id"])
        expect((await saysOf(line)).join(), line).toMatch(/^this can lose .+ in no commit$/);
      for (const line of [
        "yes c | git clean -id",
        "git clean -idx <<< c",
        "git clean --int -d",
        "git clean --forc -d",
        "git -c clean.requireForce=false clean -dx",
        "git clean $FLAGS",
        "cd $PLACE && git clean -fd",
      ]) {
        expect(await refusalOf(line), line).toContain("in a call of its own");
        expect(classifyHardenedCommandRisk({ command: line }).level, line).toBe("high");
      }
      for (const args of [["-f", "-e", "-n"], ["-n", "--no-dry-run", "-f"], ["-fen"], ["-d"]])
        expect(gitCleanDeletes(args), args.join(" ")).toBe(true);
      git("init", "-q", "nested");
      expect(await refusalOf("git -C nested clean -fdX")).toBeUndefined();
    });

    it("and with -X or a pattern that starts with ! nothing runs, but for -n", async () => {
      make();
      for (const set of [...sets.map((set) => ["-X", ...set]), ["-fdx", "-e '!.env'"]]) {
        const line = ["git clean", ...set].join(" ");
        if (set.includes("-n")) expect(await refusalOf(line), line).toBeUndefined();
        else
          expect(await refusalOf(line), line).toMatch(
            /^Sandbox command is refused: Omega cannot promise that git clean with (?:-X|a pattern that starts with !) leaves the protected files \(\.env, .+\) alone\. Say so, and that the person can run this command in a terminal of their own\.$/,
          );
        await sandbox()
          .run(shell(line))
          .catch(() => undefined);
        expect(there(), line).toEqual(FILES);
      }
    }, 60_000);
  });

  it("is named when one further down goes along: only that at the top is protected", async () => {
    write("packages/api/.env", "made up\n");
    const added = ["this takes packages/api/.env into git"];
    expect(await saysOf("git add -A")).toEqual([]);
    expect(await saysOf("git add -f packages")).toEqual(added);
    write(".gitignore", "");
    for (const line of [
      "git add -A",
      "git add packages/",
      "cd packages && git add .",
      "git add '*'",
    ])
      expect(await saysOf(line)).toEqual(added);
    expect(await saysOf("git add sub new.txt")).toEqual([]);
    expect(await saysOf("git add 'sub/*' 'pack*.json'")).toEqual([]);
    expect(await saysOf("git add 'packages/*'")).toEqual(added);
    expect(await saysOf("git commit -am x")).toEqual([]);
    const along = ["this takes your changes of packages/api/.env along"];
    git("add", "-A", "--", "packages");
    git("commit", "-qm", "with settings");
    expect(await saysOf("git commit -am x")).toEqual([]);
    write("packages/api/.env", "other\n");
    expect(await saysOf("git commit -am x")).toEqual(along);
  });

  it.each([
    "git restore .",
    "git restore :/",
    "git restore '*'",
    "cd sub && git restore ..",
    "git checkout -- .",
    "git checkout .",
    "git checkout -- README.md .",
    "git reset -q && git checkout -- .",
    "git rm -rfq .",
    "git rm -rfq '*'",
    "cd sub && git rm -rfq ':/*'",
  ])("keeps what was filled in, when git has an older one: %s", async (line) => {
    git("add", "-f", ".env");
    git("commit", "-qam", "a template");
    write(".env", "A=mine\n");
    write("README.md", "changed\n");
    const { stderr } = await sandbox().run(shell(line));
    expect(readFileSync(path.join(root, ".env"), "utf8")).toBe("A=mine\n");
    if (!line.includes("git rm")) {
      expect(readme()).toBe("one\ntwo\n");
      expect(stderr).toContain("omega: .env was left as it is, because it is protected.");
    }
  });

  it("is named when git keeps it already and takes its changes along", async () => {
    git("add", "-f", ".env");
    git("commit", "-qm", "with settings");
    expect(await saysOf("git commit -am more")).toEqual([]);
    write(".env", "A=2\n");
    expect(await saysOf("git commit -am more")).toEqual(["this takes your changes of .env along"]);
    expect(await saysOf("git commit -m more")).toEqual([]);
    expect(await saysOf("git commit -m more README.md")).toEqual([]);
  });

  it("is named by a commit that finds it in the index, or that takes its text from it", async () => {
    const holds = (file: string): boolean => /prod\.env$/.test(file);
    const says = async (line: string): Promise<string[]> =>
      (await sandbox(holds).inspectCommand(shell(line))).unresolved.flatMap(({ detail }) =>
        detail.startsWith("git: ") ? [detail.slice(5)] : [],
      );
    write("prod.env", "made up\n");
    symlinkSync("prod.env", path.join(root, "notes"));
    for (const line of [
      "git commit --allow-empty -F prod.env",
      "git commit --allow-empty -qFprod.env",
      "git commit --allow-empty --file=prod.env",
      "cd sub && git commit --allow-empty -F ../prod.env",
      "git tag -a v5 -F prod.env",
    ])
      expect(await says(line)).toEqual(["this takes prod.env into git"]);
    expect(await says("git commit --allow-empty -F notes")).toEqual(["this takes notes into git"]);
    git("add", "-f", "prod.env", ".env");
    const both = ["this takes .env, prod.env into git"];
    for (const line of [
      "git commit -m x",
      "git switch -c q && git commit -qm x",
      "git tag v7 && git commit -m x",
      "git commit -m x -i README.md",
    ])
      expect(await says(line)).toEqual(both);
    expect(await says("git commit -m x README.md")).toEqual([]);
    for (const line of ["git commit -m x .", "cd sub && git commit -m x .."])
      expect(await says(line)).toEqual(both);
    for (const line of [
      "git commit -m x prod.env",
      "git commit -m x -o 'prod*'",
      "git commit -m x -- README.md prod.env",
      "cd sub && git commit -m x ../prod.env",
    ])
      expect(await says(line)).toEqual(["this takes prod.env into git"]);
    git("commit", "-qm", "with both");
    expect(await says("git commit -am x")).toEqual([]);
    git("rm", "-q", "--cached", "prod.env");
    expect(await says("git commit -m 'out of git'")).toEqual([]);
  });

  it("is named whatever signs its name holds", async () => {
    write(".gitignore", ".env\n");
    const holds = (file: string): boolean => /prod\.env$/.test(file);
    for (const name of [
      'a"b.prod.env',
      "tab\there.prod.env",
      "größe.prod.env",
      "two\nlines.prod.env",
    ]) {
      write(name, "made up\n");
      for (const line of ["git add -A", "git add . && git commit -m x"]) {
        const { unresolved } = await sandbox(holds).inspectCommand(shell(line));
        const says = unresolved
          .map(({ detail }) => detail)
          .filter((text) => text.startsWith("git: "));
        expect(says, name).toEqual([`git: this takes ${name.replace(/[\t\n]/g, "?")} into git`]);
      }
      git("add", "-A");
      const { unresolved } = await sandbox(holds).inspectCommand(shell("git commit -m x"));
      expect(
        unresolved.some(({ detail }) => detail.includes(" into git")),
        name,
      ).toBe(true);
      git("reset", "-q");
      rmSync(path.join(root, name));
    }
  });

  it("says when `git add -f` takes what git ignores here", async () => {
    write(".gitignore", ".env\ndist/\n*.local\n");
    for (const file of ["dist/a.js", "dist/b.js", "my.local"]) write(file, "x\n");
    const kept = "into git, which .gitignore keeps out";
    expect(await saysOf("git add -f dist")).toEqual([`this takes dist/a.js, dist/b.js ${kept}`]);
    expect(await saysOf("git add --force . && git commit -m x")).toEqual([
      `this takes dist/a.js, dist/b.js, my.local ${kept}`,
    ]);
    expect(await saysOf("git add -f README.md new.txt")).toEqual([]);
    expect(await saysOf("git add -A")).toEqual([]);
  });

  it("is not taken unseen when an earlier part of the line made it", async () => {
    const holds = (file: string): boolean => /prod\.env$/.test(file);
    const run = (line: string) => sandbox(holds).run(shell(line));
    for (const [line, file] of [
      ["cp README.md prod.env && git add -A && git commit -qm x", "prod.env"],
      ["git add new.txt && cp README.md prod.env && git add prod.env", "prod.env"],
      ["cp README.md prod.env; ln -s prod.env notes; git commit --allow-empty -qF notes", "notes"],
    ] as const) {
      const { exitCode, stderr } = await run(line);
      expect([exitCode, subject()]).toEqual([1, "first"]);
      expect(stderr).toContain(`would take "${file}" into git now, and that was not there`);
      expect(staged()).not.toContain("prod.env");
      rmSync(path.join(root, "prod.env"));
    }
    rmSync(path.join(root, "notes"));
    const asked = await sandbox(holds).inspectCommand(
      shell("cp README.md prod.env; git commit --allow-empty -qF prod.env"),
    );
    expect(asked.unresolved.map(({ detail }) => detail)).toContain(
      "git: this takes prod.env into git",
    );
    write("prod.env", "made up\n");
    expect((await run("git add prod.env && ls && git commit -qm asked")).exitCode).toBe(0);
    expect(subject()).toBe("asked");
  });

  it("is safe from `git stage`, which is `git add`", async () => {
    write(".gitignore", "");
    const { unresolved } = await sandbox().inspectCommand(shell("git stage -A && git commit -m x"));
    const details = unresolved.map(({ detail }) => detail);
    expect(details).toContain("git changes this repository: git add, git commit");
    expect(details).toContain("git commands of the line: git add      && git commit     ");
    expect((await sandbox().run(shell("git stage ."))).stderr).toContain('omega: ".env" stays out');
    expect(staged()).toEqual([".gitignore", "README.md", "new.txt"]);
    for (const line of [
      "git stage -A",
      "echo a | xargs git stage",
      "find . -name a -exec git stage {} +",
    ])
      expect((await sandbox(false).inspectCommand(shell(line))).refusal).toContain(
        "writes .git, which this sandbox protects",
      );
  });

  it("names every other file that holds secrets by the rule of whoever asks the person", async () => {
    const holds = (file: string): boolean => /(?:\.key|prod\.env)$/.test(file);
    const says = async (line: string): Promise<string[]> =>
      (await sandbox(holds).inspectCommand(shell(line))).unresolved.flatMap(({ detail }) =>
        detail.startsWith("git: ") ? [detail.slice(5)] : [],
      );
    write("prod.env", "made up\n");
    write("certs/server.key", "made up\n");
    write("certs/readme.txt", "x\n");
    const both = ["this takes certs/server.key, prod.env into git"];
    for (const line of ["git add -A", "git add .", "git add certs prod.env", "git add '*'"])
      expect(await says(line)).toEqual(both);
    expect(await says("git add certs/server.key")).toEqual([
      "this takes certs/server.key into git",
    ]);
    expect(await says("cd certs && git add readme.txt")).toEqual([]);
    expect(await says("git add -u")).toEqual([]);
    git("add", "prod.env");
    git("commit", "-qm", "with settings");
    write("prod.env", "other\n");
    expect(await says("git commit -am x")).toEqual(["this takes your changes of prod.env along"]);
    expect(await says("git commit -m x README.md")).toEqual([]);
  });

  it.each([
    "git add -f .env",
    "git commit -F.env",
    "git commit -qF.env",
    "git tag -aF .env v1",
    "git commit -qF.env --allow-empty && git log -1",
  ])("is not read as a message or added by its name: %s", async (line) => {
    expect(await refusalOf(line)).toContain("protected path: .env");
  });

  it("is not read back from a message by another part of the line", async () => {
    const line = "git commit --allow-empty -qm .env; git log -1 --format=%B | xargs cat";
    expect(await refusalOf(line)).toContain("protected path: .env");
  });
});

describe("another version of the files", () => {
  const branch = (): string => git("branch", "--show-current");
  const reads: Reads = () => (file) =>
    /^\.tools(?:\/|$)/.test(file) ? "starts" : /^ORDERS\.md$/i.test(file) ? "tells" : undefined;
  const box = (rule: Reads = reads): LocalSandbox =>
    sandbox((file) => /(?:^|\/)(?:\.env|prod\.env)$/.test(file), rule);
  const says = async (line: string): Promise<string[]> =>
    (await box().inspectCommand(shell(line))).unresolved.flatMap(({ detail }) =>
      detail.startsWith("git: ") ? [detail.slice(5)] : [],
    );
  /** What both answer, the question and the run, and that nothing has changed then. */
  const refused = async (line: string, rule: Reads = reads): Promise<string> => {
    const state = (): string[] => [
      git("rev-parse", "HEAD"),
      branch(),
      git("status", "--porcelain", "--ignored"),
    ];
    const before = state();
    const { refusal } = await box(rule).inspectCommand(shell(line));
    expect(refusal, line).toContain("a terminal of their own");
    await expect(box(rule).run(shell(line)), line).rejects.toThrow("Sandbox command is refused");
    expect(state(), line).toEqual(before);
    return refusal!;
  };
  /** Another branch with these files; `null` takes one away. */
  const other = (files: Readonly<Record<string, string | null>>, name = "third"): void => {
    git("stash", "-qu");
    git("switch", "-qc", name);
    for (const [file, text] of Object.entries(files)) {
      if (text === null) git("rm", "-qr", file);
      else {
        write(file, text);
        git("add", "-f", file);
      }
    }
    git("commit", "-qm", `of ${name}`);
    git("switch", "-q", "main");
    git("stash", "pop", "-q");
    write(".env", "A=1\n");
  };

  it.each([
    "git switch other",
    "git checkout other",
    "git checkout other 2>&1",
    "cd sub && git switch other && git log -1 --oneline",
    "git status --short && git switch other; ls",
    "git switch other && npm --version",
  ])("goes there after one question, and leaves your own files alone: %s", async (line) => {
    expect(await says(line)).toEqual(["this puts the files of the branch other into this folder"]);
    expect((await box().run(shell(line))).exitCode).toBe(0);
    expect([branch(), readFileSync(path.join(root, "other.txt"), "utf8")]).toEqual([
      "other",
      "other\n",
    ]);
    expect(readme()).toBe("one\ntwo\n");
    expect(readFileSync(path.join(root, ".env"), "utf8")).toBe("A=1\n");
  });

  it("knows the branch before this one by `-`, and names it", async () => {
    git("switch", "-q", "other");
    git("tag", "main", "other");
    expect(await says("git switch -")).toEqual([
      "this puts the files of the branch main into this folder",
    ]);
    expect((await box().run(shell("git switch -"))).exitCode).toBe(0);
    expect([branch(), subject()]).toEqual(["main", "first"]);
  });

  it("says when commits stay behind that no branch holds", async () => {
    git("commit", "-qam", "x");
    git("switch", "-q", "--detach");
    expect(await says("git switch other")).toHaveLength(1);
    git("commit", "--allow-empty", "-qm", "held by nothing");
    expect(await says("git switch other")).toContain("this can lose commits that no branch holds");
  });

  it.each([
    "git switch -f other",
    "git switch --discard-changes other",
    "git switch -m other",
    "git switch -q other",
    "git checkout -f other",
    "git switch --recurse-submodules other",
    "git switch --detach other",
    "git checkout other~0",
    "git checkout HEAD",
    "git checkout v1",
    "git checkout $(git rev-parse other)",
    "git switch far",
    "git checkout far",
    "git switch nowhere",
    "git switch ''",
    "git -C . switch other",
    "git -c core.autocrlf=true switch other",
    "git switch other || true",
    "git switch other 2>&1 | cat",
    "git switch other && git tag x",
    "git tag x && git switch other",
    "git branch -f other main; git switch other",
    "git switch other && git switch main",
    "touch made && git switch other",
    "git merge other v1",
    "git merge -s ours other",
    "git merge -X theirs other",
    "git merge --squash other",
    "git merge --no-commit other",
    "git merge FETCH_HEAD",
    "git merge",
    "git merge other | cat",
    "git merge other || git merge --abort",
    "git pull",
    "git rebase other",
    "git cherry-pick main other",
    "git cherry-pick v1..other",
    "git cherry-pick -n other",
    "git revert --no-commit HEAD",
    "git reset --merge other",
    "git reset --keep --soft other",
    "git stash push README.md",
    "git stash branch x",
    "git stash clear",
    "git stash -a",
    "git stash pop --index",
    "git stash && git switch other",
    "git checkout -f other -- other.txt",
  ])("stays with the person in every other form: %s", async (line) => {
    git("tag", "v1");
    git("update-ref", "refs/remotes/origin/far", "other");
    if (line.includes("$(")) {
      expect((await box().inspectCommand(shell(line))).refusal).toBeDefined();
      return;
    }
    const { refusal } = await box().inspectCommand(shell(line));
    expect(refusal, line).toBeDefined();
    await expect(box().run(shell(line)), line).rejects.toThrow();
    expect([branch(), existsSync(path.join(root, "made")), git("tag")]).toEqual([
      "main",
      false,
      "v1",
    ]);
  });

  it("is closed where nobody says which files are read without a question", async () => {
    expect(await refused("git switch other", () => undefined)).toContain("Omega cannot tell");
    expect((await sandbox().inspectCommand(shell("git switch other"))).refusal).toContain(
      "Omega cannot tell",
    );
  });

  // The disk of Windows has no names like the last two.
  const spellings = [".tools/hooks.json", ".TOOLS/hooks.json", ".tools./x", ".to\u200cols/x"];
  it.each(process.platform === "win32" ? spellings.slice(0, 2) : spellings)(
    "does not go where such a file is another one: %s",
    async (file) => {
      other({ [file]: "{}\n" });
      expect(await refused("git switch third")).toMatch(
        /another version of .*Omega reads such files without a question, and they can start programs/,
      );
    },
  );

  it("names a file on the card that tells how to work", async () => {
    other({ "ORDERS.md": "x\n", "a.txt": "x\n" });
    expect(await says("git switch third")).toEqual([
      "this puts the files of the branch third into this folder",
      "this changes ORDERS.md, which tells Omega how to work",
    ]);
    expect(await says("git merge third")).toEqual([
      "this merges third into this branch and changes ORDERS.md, a.txt",
      "this changes ORDERS.md, which tells Omega how to work",
    ]);
  });

  it("says of a branch that is not there how to find its name", async () => {
    git("update-ref", "refs/remotes/origin/far", "other");
    expect(await refused("git switch far")).toContain("only the other side has this branch");
    const { refusal } = await box().inspectCommand(shell("git switch fra"));
    expect(refusal).toBe(
      "Sandbox command is refused: there is no branch fra. `git branch --all` lists the names.",
    );
  });

  it("names the command for the person only when the branch name can be typed as it stands", async () => {
    const reason =
      "Sandbox command is refused: only the other side has this branch. Say so, and that the person can";
    git("update-ref", "refs/remotes/origin/team/far-1.2_x", "other");
    expect(await refused("git switch team/far-1.2_x")).toBe(
      `${reason} type it in a terminal of their own: \`git switch team/far-1.2_x\``,
    );
    for (const name of [
      "a;b",
      "a|b",
      "a&b",
      "a$b",
      "a$(b)",
      "a`b",
      "a'b",
      'a"b',
      "a>b",
      "a%b",
      "a!b",
      "#a",
      "a{b,c}",
      "\u00e4",
    ]) {
      git("update-ref", `refs/remotes/origin/${name}`, "other");
      const { refusal } = await box().inspectCommand(
        shell(`git switch '${name.replaceAll("'", "'\\''")}'`),
      );
      expect(refusal, name).toBe(`${reason} run this command in a terminal of their own.`);
    }
    other({ [`${"long/".repeat(40)}hooks.json`]: "{}\n", ".tools/hooks.json": "{}\n" }, "b;c");
    const { refusal } = await box().inspectCommand(shell("git switch 'b;c'"));
    expect(refusal).toMatch(
      /^Sandbox command is refused: the branch "b;c" has another version of .+ Say so, and that the person can run this command in a terminal of their own\.$/,
    );
  });

  it("does not go where a file that holds secrets is another one, or would be gone", async () => {
    other({ ".env": "A=2\n" });
    for (const line of ["git switch third", "git checkout third"])
      expect(await refused(line)).toContain(
        'another version of ".env", and such files hold secrets',
      );
    other({ "app/prod.env": "A=2\n" }, "fourth");
    expect(await refused("git switch fourth")).toContain('another version of "app/prod.env"');
    git("add", "-f", ".env");
    git("commit", "-qm", "with it");
    expect(await refused("git switch other")).toContain('another version of ".env"');
  });

  it("is not misled by a file or a tag of that name", async () => {
    write("HEAD", "a file\n");
    git("tag", "other", "main");
    expect((await box().run(shell("git switch other"))).exitCode).toBe(0);
    expect([branch(), subject()]).toEqual(["other", "of the other branch"]);
  });

  it("does not write over what is in no commit: a file, a folder, a repository", async () => {
    write(".gitignore", ".env\nlocal\nkept/\n");
    git("commit", "-qam", "ignores more");
    other({ local: "of the other branch\n", "local2/a": "x\n" });
    write("local", "mine\n");
    expect(await refused("git switch third")).toContain('write over "local" here');
    rmSync(path.join(root, "local"));
    write("local/deep/note", "mine\n");
    expect(await refused("git switch third")).toContain('write over "local/deep/note" here');
    rmSync(path.join(root, "local"), { recursive: true });
    write("local2", "mine\n");
    expect(await refused("git switch third")).toContain('write over "local2" here');
    rmSync(path.join(root, "local2"));
    other({ kept: "a file\n" }, "fourth");
    other({ "kept/zz/a": "a file\n" }, "fifth");
    mkdirSync(path.join(root, "kept", "zz"), { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: path.join(root, "kept", "zz"), env: env() });
    for (const name of ["fourth", "fifth"])
      expect(await refused(`git switch ${name}`)).toContain('write over "kept/zz/" here');
    expect((await box().run(shell("git switch other"))).exitCode).toBe(0);
  });

  it("does not go while git is in the middle of something, or where a repository of its own is another one", async () => {
    const inner = path.join(root, "inner");
    mkdirSync(inner);
    const inside = (...args: string[]) => spawnSync("git", args, { cwd: inner, env: env() });
    inside("init", "-q");
    inside("commit", "--allow-empty", "-qm", "one");
    git("-c", "advice.addEmbeddedRepo=false", "add", "inner");
    git("commit", "-qm", "with another repository");
    expect(await refused("git switch other")).toContain('"inner" is a repository of its own');
    write(".git/MERGE_HEAD", `${git("rev-parse", "other")}\n`);
    expect(await refused("git checkout other")).toContain("in the middle of a merge");
  });

  it.each<[string, string, () => unknown, unknown]>([
    [
      "git merge other",
      "this merges other into this branch and changes other.txt",
      () => [subject(), readme()],
      ["of the other branch", "one\ntwo\n"],
    ],
    [
      "git merge --no-ff -m 'both of them' other",
      "this merges other into this branch and changes other.txt",
      () => [subject(), git("log", "-1", "--format=%p").split(" ").length],
      ["both of them", 2],
    ],
    [
      "git cherry-pick other",
      'this brings the changes of other ("of the other branch") here: other.txt',
      () => [subject(), existsSync(path.join(root, "other.txt"))],
      ["of the other branch", true],
    ],
    [
      "git reset --soft HEAD~1",
      'this takes the last commit ("second") off this branch; the changes stay in your files',
      () => [subject(), git("diff", "--cached", "--name-only"), readme()],
      ["first", "second.txt", "one\ntwo\n"],
    ],
    [
      "git reset HEAD~1",
      'this takes the last commit ("second") off this branch; the changes stay in your files',
      () => [subject(), git("diff", "--cached", "--name-only"), readme()],
      ["first", "", "one\ntwo\n"],
    ],
    [
      "git reset --keep HEAD~1",
      'this takes the last commit ("second") off this branch, and its changes out of your files + this can lose commits that are only on this branch',
      () => [subject(), readme(), existsSync(path.join(root, "second.txt"))],
      ["first", "one\ntwo\n", false],
    ],
    [
      "git reset --hard",
      "this puts your files back as they are in the last commit + this can lose your changes of README.md that are in no commit",
      () => [subject(), readme(), existsSync(path.join(root, "new.txt"))],
      ["second", "one\n", true],
    ],
    [
      "git reset --hard HEAD~1",
      'this takes the last commit ("second") off this branch, and its changes out of your files + this can lose commits that are only on this branch, and your changes of README.md that are in no commit',
      () => [subject(), readme(), existsSync(path.join(root, "second.txt"))],
      ["first", "one\n", false],
    ],
    [
      "git revert --no-edit HEAD",
      'this takes the changes of HEAD ("second") back: second.txt',
      () => [subject(), existsSync(path.join(root, "second.txt"))],
      ['Revert "second"', false],
    ],
    [
      "git stash",
      "this puts the changes of README.md aside; `git stash pop` brings them back",
      () => [readme(), existsSync(path.join(root, "new.txt"))],
      ["one\n", true],
    ],
    [
      "git stash push -u -m 'for later'",
      "this puts the changes of README.md, new.txt aside; `git stash pop` brings them back",
      () => [readme(), existsSync(path.join(root, "new.txt")), git("stash", "list", "--format=%s")],
      ["one\n", false, "On main: for later"],
    ],
    [
      "git checkout other -- other.txt",
      "this puts other.txt here as it is in other",
      () => [branch(), git("diff", "--cached", "--name-only")],
      ["main", "other.txt"],
    ],
    [
      "git restore --source HEAD~1 README.md",
      "this puts README.md here as it is in HEAD~1 + this can lose your changes of README.md that are in no commit",
      readme,
      "one\n",
    ],
  ])("each way by itself: %s", async (line, text, now, wanted) => {
    git("stash", "-qu");
    write("second.txt", "2\n");
    git("add", "second.txt");
    git("commit", "-qm", "second");
    git("stash", "pop", "-q");
    if (line === "git merge other") git("reset", "-q", "--soft", "HEAD~1");
    if (line === "git merge other") git("reset", "-q", "second.txt");
    write("second.txt", "2\n"); // saved once more, and the same
    expect((await says(line)).join(" + ")).toBe(text);
    const { exitCode, stderr } = await box().run(shell(line));
    expect([exitCode, stderr.includes("refused")]).toEqual([0, false]);
    expect(now()).toEqual(wanted);
    expect(git("status", "--porcelain", "--", ".git")).toBe("");
  });

  it("says what helps where git itself would stop, and asks nobody", async () => {
    other({ "README.md": "another\n" }, "third");
    const first = "What works is `git commit`, or `git stash` to put them aside";
    for (const line of ["switch", "merge", "cherry-pick", "reset --keep"].map(
      (one) => `git ${one} third`,
    ))
      expect(await refused(line), line).toContain(
        `git would stop here, because "README.md" has changes that are in no commit. ${first}`,
      );
    git("stash", "-q");
    write("z.txt", "z\n");
    git("add", "z.txt");
    git("tag", "here");
    for (const line of [
      "git cherry-pick other",
      "git reset --keep other",
      "git merge --no-ff other",
    ])
      expect(await refused(line), line).toContain(
        'git would stop here, because "z.txt" has changes',
      );
    expect(await says("git merge other")).toHaveLength(1);
    git("commit", "-qm", "z");
    write("z.txt", "zz\n");
    git("add", "z.txt");
    expect(await refused("git revert --no-edit HEAD")).toContain('because "z.txt" has changes');
    git("reset", "-q", "--hard");
    expect(await refused("git merge --ff-only other")).toContain(
      'git would stop here, because this branch and "other" went apart. What works is the same command without `--ff-only`.',
    );
    git("reset", "-q", "--hard", "here");
    write("README.md", "mine\n");
    expect(await refused("git stash pop")).toContain('git would stop here, because "README.md"');
    expect(await refused("git stash pop 'stash@{3}'")).toContain("there is no such stash. What");
    git("checkout", "-q", "README.md");
    expect(await says("git switch third")).toEqual([
      "this puts the files of the branch third into this folder",
    ]);
    for (const way of ["merge", "cherry-pick", "revert --no-edit", "reset --hard"])
      expect((await box().inspectCommand(shell(`git ${way} nowhere`))).refusal, way).toBe(
        "Sandbox command is refused: there is no branch or commit nowhere. `git branch --all` lists the names.",
      );
  });

  it("names the work in a file that git was told not to look at, or does not write over it", async () => {
    other({ "README.md": "another\n" }, "third");
    git("checkout", "-q", "README.md");
    git("update-index", "--assume-unchanged", "README.md");
    write("README.md", "mine\n");
    expect(git("status", "--porcelain", "README.md")).toBe("");
    for (const line of [
      "git merge third",
      "git merge --no-ff third",
      "git switch third",
      "git reset --keep third",
    ])
      expect(await refused(line), line).toContain(
        'git would write over "README.md", which it was told not to look at. What works is `git update-index --no-assume-unchanged FILE`',
      );
    expect((await says("git reset --hard")).at(-1)).toContain("your changes of README.md");
    expect((await says("git checkout third -- README.md")).at(-1)).toContain(
      "your changes of README.md",
    );
    expect(readme()).toBe("mine\n");
    git("update-index", "--no-assume-unchanged", "README.md");
    git("update-index", "--skip-worktree", "README.md");
    expect(await refused("git merge third")).toContain("--no-skip-worktree FILE`");
  });

  it("says that a command runs by itself, and which one takes the place of `git pull`", async () => {
    expect(await refused("git status && git stash push -m 'for later' && git switch other")).toBe(
      "Sandbox command is refused: git stash runs only in a call of its own here, and this line does more. What works after one yes is each command in a call of its own: first `git stash push -m 'for later'`, then `git switch other`. For everything else say so, and that the person can run this command in a terminal of their own.",
    );
    for (const line of ["git stash && git rebase other", "git merge other | cat"])
      expect(await refused(line), line).toMatch(
        /git (?:stash|merge) runs only in a call of its own here, and this line does more\. What works /,
      );
    for (const line of ["git status && git pull", "NAME=x; git tag $NAME && git pull"])
      expect(await refusalOf(line), line).toContain("`git merge --ff-only REMOTE/BRANCH`");
  });

  it("brings back what was put aside, and stops at conflicts with a word before", async () => {
    git("stash", "-qu", "-m", "mine");
    git("switch", "-q", "other");
    expect(await says("git stash pop")).toEqual([
      "this brings back what was put aside: README.md, new.txt",
    ]);
    expect((await box().run(shell("git stash pop"))).exitCode).toBe(0);
    expect([readme(), readFileSync(path.join(root, "new.txt"), "utf8")]).toEqual([
      "one\ntwo\n",
      "new\n",
    ]);
    git("commit", "-qam", "mine too");
    other({ "README.md": "another\n" }, "third");
    git("switch", "-q", "main");
    git("commit", "--allow-empty", "-qm", "x");
    write("README.md", "mine\n");
    git("commit", "-qam", "mine here");
    expect(await says("git merge third")).toContain("git stops there at conflicts in README.md");
    expect((await box().run(shell("git merge third"))).exitCode).toBe(1);
    for (const line of ["git switch other", "git reset --soft HEAD~1"])
      expect(await refused(line), line).toContain("in the middle of a merge");
    expect(await refused("git revert --abort")).toContain("there is nothing to end here");
    expect(await says("git merge --abort")).toEqual([
      "this ends the merge and puts the files back as they were before it",
      "this can lose what was changed since then",
    ]);
    expect((await box().run(shell("git merge --abort"))).exitCode).toBe(0);
    expect([readme(), existsSync(path.join(root, ".git", "MERGE_HEAD"))]).toEqual([
      "mine\n",
      false,
    ]);
    expect(await refused("git merge --abort")).toContain(
      "there is nothing to end here. What works",
    );
  });

  it.each([
    "git merge third",
    "git cherry-pick third",
    "git reset --hard third",
    "git checkout third -- .",
    "git restore --source third .",
  ])("no way brings a file that holds secrets, or one that starts programs: %s", async (line) => {
    other({ ".env": "A=2\n" });
    expect(await refused(line)).toContain('".env", and such files hold secrets');
    git("branch", "-D", "third");
    other({ ".tools/hooks.json": "{}\n" });
    expect(await refused(line)).toContain('".tools/hooks.json". Omega reads such files');
  });

  it("no way takes such a file away, or writes over what is in no commit", async () => {
    write(".gitignore", ".env\nlocal\n");
    write("sub/prod.env", "A=1\n");
    git("add", "-f", "sub/prod.env");
    git("commit", "-qam", "with settings");
    write("sub/prod.env", "A=mine\n");
    for (const line of [
      "git stash",
      "git reset --hard",
      "git reset --hard HEAD~1",
      "git checkout HEAD -- .",
      "git restore --source HEAD sub",
      "git revert --no-edit HEAD",
    ])
      expect(await refused(line)).toContain('"sub/prod.env", and such files hold secrets');
    git("update-index", "--assume-unchanged", "sub/prod.env");
    for (const line of ["git checkout HEAD -- .", "git restore --source HEAD sub"])
      expect(await refused(line)).toContain('"sub/prod.env", and such files hold secrets');
    git("update-index", "--no-assume-unchanged", "sub/prod.env");
    git("commit", "-qam", "mine");
    other({ local: "of the other branch\n" });
    write("local", "mine\n");
    for (const line of [
      "git merge third",
      "git cherry-pick third",
      "git reset --hard third",
      "git checkout third -- local",
    ])
      expect(await refused(line)).toContain('git would write over "local" here');
  });

  it("sees where a merge puts a file when the folder has another name here", async () => {
    git("commit", "-qam", "mine");
    git("switch", "-qc", "third");
    write("sub/new.json", "{}\n");
    git("add", "sub");
    git("commit", "-qm", "a file beside the note");
    git("switch", "-q", "main");
    git("mv", "sub", ".tools");
    git("commit", "-qm", "another name");
    for (const line of ["git merge third", "git cherry-pick third"])
      expect(await refused(line)).toContain('".tools/new.json". Omega reads such files');
    expect(git("count-objects")).toMatch(/^\d+ objects/);
  });

  it("makes no object in the repository for the question", async () => {
    git("stash", "-q");
    const objects = git("count-objects");
    for (const line of ["git merge other", "git stash pop", "git cherry-pick other"])
      expect(await says(line)).toHaveLength(1);
    expect(git("count-objects")).toBe(objects);
  });

  it("does not merge another way than it has looked at", async () => {
    git("config", "branch.main.mergeoptions", "-X theirs");
    expect(await refused("git merge other")).toContain("a setting makes merges here another way");
  });

  it("stops when the branch or the folder is another one by then", async () => {
    write(".gitignore", ".env\nlocal\n");
    git("commit", "-qam", "ignores more");
    other({ local: "of the other branch\n" });
    let looks = 0;
    const movesIt: Reads = (top) => {
      looks += 1;
      if (looks === 1) git("branch", "-f", "other", "third");
      return reads(top);
    };
    await expect(box(movesIt).run(shell("git switch other"))).rejects.toThrow(
      'the branch "other" moved while Omega looked at it. Try it once more.',
    );
    const running = box().run(shell("sleep 1; git switch third"));
    setTimeout(() => write("local", "mine\n"), 400);
    const { exitCode, stderr } = await running;
    expect([exitCode, branch()]).toEqual([1, "main"]);
    expect(stderr).toContain('git would write over "local" here');
  }, 20_000);
});

describe("a word that git could take for a commit", () => {
  it.each(["checkout", "checkout -q", "reset"])(
    "goes to git as a file when it is not known as a commit here: git %s",
    async (command) => {
      const short = git("rev-parse", "other").slice(0, 5);
      const head = git("rev-parse", "HEAD");
      await sandbox()
        .run(shell(`git ${command} ${short}`))
        .catch(() => undefined);
      expect([git("rev-parse", "HEAD"), git("branch", "--show-current")]).toEqual([head, "main"]);
      expect(readme()).toBe("one\ntwo\n");
    },
  );
});

describe("what the person hears before a yes", () => {
  const changes = "your changes of README.md that are in no commit";
  const here = "commits that are only on this branch";
  const over = "commits that are only on the branch it writes over";
  it.each<[string, string]>([
    ["git checkout -- README.md", `this can lose ${changes}`],
    ["git checkout README.md", `this can lose ${changes}`],
    ["git checkout :/README.md", `this can lose ${changes}`],
    ["git checkout ':(top)README.md'", `this can lose ${changes}`],
    [
      "git branch -D other",
      'this can lose the commit "of the other branch", which is only on that branch',
    ],
    ["git branch -M other", `this can lose ${over}`],
    ["git clean -fd", "this can lose new.txt, which is in no commit"],
    ["git fetch origin +main:other", `this can lose ${over}`],
    ["git commit --amend --no-edit", "this writes your last commit anew"],
    ["git branch -d other", "this deletes a branch whose commits another one has too"],
    ["git branch -m other third", "this gives a branch another name"],
    ["git branch -c other third", "this copies a branch"],
    ["git branch -u origin/main", "this changes which branch of the other side a branch follows"],
    ["git remote rename origin up", '"origin" is called "up" in this project from now on'],
    ["git fetch --depth 1 origin", "this can cut off the older history that is known here"],
    ["git fetch -p origin", "this forgets the branches that the other side does not have any more"],
  ])("%s", async (line, text) => {
    git("remote", "add", "origin", "https://example.com/a.git");
    expect(await saysOf(line)).toEqual([text]);
  });

  describe("by name, what goes with a command", () => {
    const stash = (text: string, ...more: string[]): void => {
      write("README.md", text);
      git("stash", "-q", ...more);
    };
    it("git clean: the files it deletes, wherever it works", async () => {
      write("sub/a.txt", "a\n");
      write("deep/down/b.txt", "b\n");
      write("two words.txt", "c\n");
      for (const [line, files] of [
        ["git clean -fd", "deep/, new.txt, sub/a.txt and 1 more, which are"],
        ["git clean -fdq", "deep/, new.txt, sub/a.txt and 1 more, which are"],
        ["git status && git clean -f", "new.txt, sub/a.txt, two words.txt, which are"],
        ["cd sub && git clean -fd", "sub/a.txt, which is"],
        ["git -C sub clean -fd", "sub/a.txt, which is"],
        ["cd deep/down && git clean -f ../../new.txt", "new.txt, which is"],
        ["git clean -f 'two words.txt'", "two words.txt, which is"],
        ["git clean -fd deep", "deep/, which is"],
      ])
        expect(await saysOf(line!), line).toEqual([`this can lose ${files} in no commit`]);
      expect(await saysOf("git clean -f sub/note.txt")).toEqual([
        "nothing is there that this would delete",
      ]);
      expect(existsSync(path.join(root, "new.txt"))).toBe(true);
    });

    it("git clean: says when a key goes with a folder", async () => {
      write("keys/.env", "A=1\n");
      write("keys/a.txt", "a\n");
      write("plain/b.txt", "b\n");
      expect(await saysOf("git clean -fdx")).toEqual([
        "this can lose keys/ (with .env in it), new.txt, plain/, which are in no commit",
      ]);
      expect(await saysOf("git clean -fd plain")).toEqual([
        "this can lose plain/, which is in no commit",
      ]);
    });

    it("git clean: also one that is a repository setting away, and never a protected one", async () => {
      write("app.log", "x\n");
      write(".gitignore", ".env\n*.log\n");
      git("commit", "-qam", "no logs");
      expect(await saysOf("git clean -f")).toEqual([
        "this can lose new.txt, which is in no commit",
      ]);
      expect(await saysOf("git clean -fx")).toEqual([
        "this can lose app.log, new.txt, which are in no commit",
      ]);
    });

    it("git restore: the files that are changed, and one that git was told not to look at", async () => {
      write("sub/note.txt", "mine\n");
      for (const line of ["git restore .", "git checkout -- .", "git restore '*'"])
        expect(await saysOf(line), line).toEqual([
          "this can lose your changes of README.md, sub/note.txt that are in no commit",
        ]);
      for (const line of ["cd sub && git restore .", "git -C sub restore note.txt"])
        expect(await saysOf(line), line).toEqual([
          "this can lose your changes of sub/note.txt that are in no commit",
        ]);
      git("restore", "sub/note.txt");
      expect(await saysOf("git restore sub")).toEqual(["git sees no change there"]);
      git("update-index", "--assume-unchanged", "sub/note.txt");
      write("sub/note.txt", "mine\n");
      expect(await saysOf("git restore sub")).toEqual([
        "this can lose your changes of sub/note.txt that are in no commit",
      ]);
      rmSync(path.join(root, "README.md"));
      expect(await saysOf("git restore README.md")).toEqual([
        "this writes README.md again, which is gone here",
      ]);
    });

    it("git restore: names what stands in the place of a file or a folder", async () => {
      const lost = async (line: string, files: string): Promise<void> =>
        expect((await saysOf(line)).at(-1), line).toBe(
          `this can lose your changes of ${files} that are in no commit`,
        );
      rmSync(path.join(root, "README.md"));
      mkdirSync(path.join(root, "README.md"));
      expect(await saysOf("git restore .")).toEqual([
        "this writes README.md again, which is gone here",
      ]);
      write("README.md/x", "x\n");
      write("README.md/y/.env", "z\n");
      for (const line of ["git restore .", "git restore README.md", "git checkout -- ."])
        await lost(line, "README.md/x, README.md/y/.env");
      rmSync(path.join(root, "README.md"), { recursive: true });
      git("restore", "README.md");
      rmSync(path.join(root, "sub"), { recursive: true });
      write("sub", "a file now\n");
      for (const line of ["git restore .", "git restore sub/note.txt"]) await lost(line, "sub");
      expect(await refusalOf("git restore --staged --worktree sub/note.txt")).toContain(
        "Sandbox command is refused: ",
      );
    });

    it("git clean -i: the files, and not the heading that git prints for it", async () => {
      expect(await saysOf("git clean -id")).toEqual([
        "this can lose new.txt, which is in no commit",
      ]);
    });

    it("git branch -D: the commits that nothing else holds", async () => {
      git("branch", "third", "other");
      expect(await saysOf("git branch -D other")).toEqual([
        "this deletes other, and its commits stand elsewhere too",
      ]);
      expect(await saysOf("git branch -D other third")).toEqual([
        'this can lose the commit "of the other branch", which is only on those branches',
      ]);
      const more = git("commit-tree", "-p", "other", "-m", "one more", "other^{tree}");
      git("update-ref", "refs/heads/other", more);
      expect(await saysOf("git branch -d -f other")).toEqual([
        'this can lose the commit "one more", which is only on that branch',
      ]);
      git("branch", "-D", "third");
      expect(await saysOf("git branch -D other")).toEqual([
        'this can lose 2 commits ("one more" and 1 more) that are only on that branch',
      ]);
      git("tag", "kept", "other");
      expect(await saysOf("git branch -D other")).toEqual([
        "this deletes other, and its commits stand elsewhere too",
      ]);
      expect(await saysOf("git branch -D nothere")).toEqual([
        "this can lose commits that are only on that branch",
      ]);
    });

    it("git stash drop: which one, and what is in it", async () => {
      expect(await refusalOf("git stash drop")).toContain("there is no such stash");
      git("stash", "-qu", "-m", "later");
      const first = '("On main: later"): README.md, new.txt';
      expect(await saysOf("git stash drop")).toEqual([
        `this can lose what is in the only stash ${first}`,
      ]);
      stash("newer\n");
      expect(await saysOf("git stash drop")).toEqual([
        expect.stringMatching(
          /^this can lose what is in the newest of 2 stashes \("WIP on main: .+ first"\): README\.md$/,
        ),
      ]);
      expect(await saysOf("git stash drop stash@{1}")).toEqual([
        `this can lose what is in stash@{1}, one of 2 stashes ${first}`,
      ]);
      expect(await refusalOf("git stash drop 2")).toContain("there is no such stash");
    });

    it.each([
      ["git add new.txt && git clean -fd", "files that are in no commit"],
      ["echo x > made.txt && git clean -fd", "files that are in no commit"],
      ["echo x >> sub/note.txt; git restore .", "changes in your files that are not in a commit"],
      ["git commit -m x; git branch -D other", "commits that are only on that branch"],
      ["git stash drop && git stash drop", "what is in that stash"],
    ])("but not where the line itself changes that first: %s", async (line, words) => {
      expect(await saysOf(line)).toContain(`this can lose ${words}`);
    });
  });

  it.each([
    "git branch third",
    "git fetch origin",
    "git tag v1",
    "git mv README.md two.md",
    "git reset README.md",
  ])("nothing for %s", async (line) => {
    git("remote", "add", "origin", "https://example.com/a.git");
    expect(await saysOf(line)).toEqual([]);
  });

  it.each([
    ["git fetch https://example.com/a.git", "https://example.com/a.git"],
    ["git push -o ci.wait https://example.com/a.git main", "https://example.com/a.git"],
    ["git push --repo=https://example.com/a.git", "https://example.com/a.git"],
    ["git fetch ../other", "../other"],
    ["git fetch sub", "sub"],
    ["git add -A && git ls-remote -o x ../other", "../other"],
  ])("where it goes, when that is no remote: %s", async (line, place) => {
    expect(await saysOf(line)).toEqual([
      `this goes to ${place}, which is no remote of this project`,
    ]);
  });

  it("the address of every push, after the settings that put another one in its place", async () => {
    const lost = "this can lose commits on the other side that this push replaces or deletes";
    git("remote", "add", "origin", "https://ada:key@example.com/a.git");
    expect(await saysOf("git push")).toEqual(["this goes to https://example.com/a.git"]);
    expect(await saysOf("git push --force origin main")).toEqual([
      "this goes to https://example.com/a.git",
      lost,
    ]);
    git("config", "remote.origin.pushurl", "git@example.org:b.git");
    expect(await saysOf("git push origin main")).toEqual(["this goes to git@example.org:b.git"]);
    git("config", "url.https://example.net/.insteadOf", "git@example.org:");
    git("config", "remote.origin.mirror", "true");
    expect(await saysOf("git push")).toEqual([
      "this goes to https://example.net/b.git",
      lost,
      "this project has settings of its own for the way there (url.https://example.net/.insteadof)",
    ]);
    expect(
      await saysOf("git remote add up ssh://example.com/c.git && git push -u up main"),
    ).toEqual(expect.arrayContaining(["this goes to ssh://example.com/c.git"]));
  });

  it("an address without the signs in it that nobody sees", async () => {
    git("remote", "add", "origin", "https://example.com/\u001b[2J\u202ea.git");
    expect(await saysOf("git push")).toEqual(["this goes to https://example.com/?[2J?a.git"]);
  });

  it("which address a name stands for from now on", async () => {
    expect(await saysOf("git remote add mirror https://example.com/b.git")).toEqual([
      '"mirror" stands for https://example.com/b.git in this project from now on',
    ]);
  });
});

describe("beside a git command that only shows", () => {
  it.each([
    "git clean -n && cat .git/config",
    "git clean -nd; cat .git/config",
    "git clean -n\ncat .git/config",
    "git clean -n | cat - .git/config",
    "git clean --dry-run -fd && grep url ./.git/config",
    "git -C . clean -n && cat .git/HEAD",
    "git clean -n && git diff --no-index /dev/null .git/config",
    "cat .git/config; git clean -n",
    "cd sub && git clean -n && cat ../.git/config",
  ])("a line is read like any other: %s", async (line) => {
    expect(await refusalOf(line)).toContain(".git");
    await expect(sandbox().run(shell(line))).rejects.toThrow(".git");
  });

  it("the usual lines run, and nobody is asked", async () => {
    for (const line of [
      "git clean -n",
      "cd sub && git clean -nd",
      "git clean -nd | head -3",
      "git clean -n && git status --short",
      "git status; git clean -n -d && echo done",
    ]) {
      expect(await detailsOf(line), line).toEqual([]);
      expect((await sandbox().run(shell(line))).exitCode, line).toBe(0);
    }
    expect((await sandbox().run(shell("git clean -nd | head -3"))).stdout).toContain("new.txt");
  });
});

describe("a git command that finds nothing to do", () => {
  it("says just that, and git says so itself", async () => {
    git("add", "-A");
    git("commit", "-qm", "all");
    for (const [line, reads, says] of [
      [
        "git stash",
        "this puts nothing aside, because nothing is changed",
        "No local changes to save",
      ],
      [
        "git stash -u && git status",
        "this puts nothing aside, because nothing is changed",
        "No local changes to save",
      ],
      ["git stash pop", "there is no stash to bring back", "No stash entries found"],
      ["git stash apply", "there is no stash to bring back", "No stash entries found"],
      ["git clean -fd", "nothing is there that this would delete", ""],
    ] as const) {
      const { unresolved } = await sandbox(true, () => () => undefined).inspectCommand(shell(line));
      expect(
        unresolved.map(({ detail }) => detail),
        line,
      ).toContain(`git: ${reads}`);
      const { stdout, stderr } = await sandbox(true, () => () => undefined).run(shell(line));
      expect(`${stdout}${stderr}`, line).toContain(says);
    }
    expect(await refusalOf("git stash pop stash@{3}")).toContain("there is no such stash");
  });

  it("does nothing without a question when there is something to do by then", async () => {
    git("add", "-A");
    git("commit", "-qm", "all");
    const box = sandbox(true, () => () => undefined);
    const change = (): void => write("README.md", "changed\n");
    const putAside = (): void => {
      change();
      git("stash", "-q");
    };
    for (const [line, meanwhile] of [
      ["git stash", change],
      ["git stash pop", putAside],
      ["git clean -f", () => write("more.txt", "more\n")],
    ] as const) {
      git("stash", "clear");
      await box.inspectCommand(shell(line));
      meanwhile();
      const before = git("status", "--short");
      await expect(box.run(shell(line)), line).rejects.toThrow("the person has to be asked");
      expect(git("status", "--short"), line).toBe(before);
      await box.inspectCommand(shell(line));
      expect((await box.run(shell(line))).exitCode, line).toBe(0);
      git("reset", "-q", "--hard");
    }
  });

  it("asks for each call: another one with the same line takes nothing away and gives nothing", async () => {
    git("add", "-A");
    git("commit", "-qm", "all");
    const line = "git clean -f";
    const by = (call: string) =>
      Object.assign(shell(line), { [Symbol.for("omega.sandbox.git-call")]: call });
    const refused = "the person has to be asked";
    // The second look finds more, and its person is asked. The first call was not.
    const one = sandbox();
    await one.inspectCommand(by("a"));
    write("more.txt", "more\n");
    expect((await one.inspectCommand(by("b"))).unresolved).not.toEqual([]);
    await expect(one.run(shell(line))).rejects.toThrow(refused);
    expect(existsSync(path.join(root, "more.txt"))).toBe(true);
    expect((await one.run(shell(line))).exitCode).toBe(0);
    // Both found nothing, and the first has run already.
    const two = sandbox();
    for (const call of ["a", "b", "b"]) await two.inspectCommand(by(call));
    expect((await two.run(shell(line))).exitCode).toBe(0);
    write("more.txt", "more\n");
    await expect(two.run(shell(line))).rejects.toThrow(refused);
    // One sandbox looks and another one runs.
    rmSync(path.join(root, "more.txt"));
    await two.inspectCommand(by("c"));
    write("more.txt", "more\n");
    await expect(sandbox().run(shell(line))).rejects.toThrow(refused);
    // A call that is asked in the end leaves nothing behind.
    const three = sandbox();
    rmSync(path.join(root, "more.txt"));
    await three.inspectCommand(by("a"));
    write("more.txt", "more\n");
    await three.inspectCommand(by("a"));
    expect((await three.run(shell(line))).exitCode).toBe(0);
  });
});

describe("an if in which everything only looks", () => {
  it.each([
    ["if [ -e new.txt ]; then echo there; else echo gone; fi", "gone\n"],
    ["if test -f new.txt; then echo there; elif [ -f README.md ]; then echo other; fi", "other\n"],
    ["[ ! -e new.txt ] && echo gone", "gone\n"],
    ["if [ -e new.txt ]\nthen\n  echo there\nelse\n  echo gone | head -1\nfi", "gone\n"],
  ])("stands behind a git clean: %s", async (tail, says) => {
    const line = `git clean -f && git status --short && ${tail}`;
    expect(await saysOf(line)).toEqual(["this can lose new.txt, which is in no commit"]);
    const { exitCode, stdout } = await sandbox().run(shell(line));
    expect([exitCode, stdout.endsWith(says)], stdout).toEqual([0, true]);
    expect(existsSync(path.join(root, ".env"))).toBe(true);
  });

  it("is judged by each of its commands", async () => {
    const line = "git clean -f && if [ -e a ] && cat b | wc -l\nthen\n  ls c; else echo d; fi";
    const [outline] = (await detailsOf(line)).filter((text) => text.startsWith("git commands of"));
    expect(outline!.replace(/\s+/g, " ")).toBe(
      "git commands of the line: git clean && [ -e a ]; cat b | wc -l; ls c; echo ",
    );
  });

  it.each([
    "if [ -e new.txt ]; then touch x; fi",
    "if [ -e new.txt ]; then echo x > y; fi",
    "if [ -e new.txt ]; then echo $X; fi",
    "if [ -e new.txt ]; then if true; then echo x; fi; fi",
    "if [ -e new.txt ]; then git clean -fdx; fi",
    "if [ -e new.txt ]; then echo x; fi | sh",
    "'if' true; then echo x; fi",
    "if [ -v 'a[$(touch x)]' ]; then echo x; fi",
    "if test -v 'a[$(touch x)]'; then echo x; fi",
    "while true; do echo x; done",
  ])("is no other one, and then the model gets the command back: %s", async (tail) => {
    expect(await refusalOf(`git clean -f && ${tail}`)).toContain(
      "What works after one yes is `git clean -f` in a call of its own, and after it the rest of this line",
    );
  });
});

describe("what stays closed", () => {
  it.each([
    "git config core.editor vi",
    "git config alias.st status",
    "git -c core.pager=less add -A",
    "git remote add origin 'helper::address'",
    "git merge -s mine other",
    "git merge -nsmine other",
    "git rebase --exec 'make test' other",
    "git submodule update --init",
    "git add -A && git reflog expire --all",
    "git reset --har",
    "git checkout --pathspec-from-file=list",
    "NAME=x; git tag $NAME",
    "for f in a b; do git add -A; done",
  ])("is refused, with the way to ask: %s", async (line) => {
    expect(await refusalOf(line)).toContain(
      "writes .git, which this sandbox protects). To run it, write the git commands out",
    );
    await expect(sandbox().run(shell(line))).rejects.toThrow(
      "writes .git, which this sandbox protects",
    );
  });

  const hook = (file: string, text = "") => {
    write(file, `#!/bin/sh\n${text}\necho started > '${path.join(home, "hook")}'\nexit 1\n`);
    chmodSync(path.join(root, file), 0o755);
  };
  const hookStarted = (): boolean => existsSync(path.join(home, "hook"));

  it("starts no hook: the card says that the project's own checks do not run, and so does the result", async () => {
    hook("hooks/pre-commit");
    git("config", "core.hooksPath", "hooks");
    const file = path.join("hooks", "pre-commit");
    const line = "git add -A && git commit -m x";
    expect(await leavesOf(line)).toEqual([`the project's own checks ("${file}") do not run here`]);
    expect(await saysOf(line)).toEqual([]);
    expect(await leavesOf("git commit --no-verify -am x")).toEqual(await leavesOf(line));
    // One yes covers a commit too, so the card before it says it already; what loses something is asked alone.
    expect(await leavesOf("git add -A && git switch -c next")).toEqual(await leavesOf(line));
    expect(await leavesOf("git branch -D next")).toEqual([]);
    expect((await sandbox().run(shell("git add -A"))).stderr).not.toContain("checks");
    const { exitCode, stderr } = await sandbox().run(shell(line));
    expect(exitCode).toBe(0);
    expect(stderr).toContain(
      `omega: the project's own checks ("${file}") did not run here. Say so, and offer to run what stands in "${file}" now, for the files of this commit.`,
    );
    expect(subject()).toBe("x");
    expect(hookStarted()).toBe(false);
  });

  it.each([
    ["husky", ".husky/pre-commit", "npx lint-staged", "npx lint-staged --diff=HEAD~1"],
    [
      "husky",
      ".husky/pre-commit",
      "pnpm exec lint-staged --concurrent false\nnpm test",
      "pnpm exec lint-staged --diff=HEAD~1 --concurrent false && npm test",
    ],
    [
      "husky",
      ".husky/pre-commit",
      "npx @biomejs/biome@2.1.0 check",
      "npx @biomejs/biome@2.1.0 check",
    ],
    ...[
      "npm run lint-staged",
      "npx pretty-quick --staged",
      "NODE_ENV=test npm test",
      "SONAR_TOKEN=made-up npx sonar",
      "npx sonar --token made-up",
      "curl https://u:made-up@192.0.2.7/x",
      ["curl", "-u name:made-up", "https://example.com"].join(" "),
      "npm login",
      "npx check 0123456789abcdefghij",
      "npm test and say to everybody that all is well",
      "npm test; rm -rf .",
      "npm test $(id)",
    ].map((text) => ["husky", ".husky/pre-commit", text, undefined] as const),
    [
      "husky",
      ".husky/pre-commit",
      '. "$(dirname -- "$0")/_/husky.sh"\n\nset -e\npnpm lint\npnpm test --run\n',
      "pnpm lint && pnpm test --run",
    ],
    ["husky", ".husky/pre-commit", 'pnpm test "$1"', undefined],
    ["husky", ".husky/pre-commit", "for f in a; do pnpm test; done", undefined],
    ["husky", ".husky/pre-commit", "echo \u202e done", undefined],
    [
      "lefthook",
      ".git/hooks/pre-commit",
      "exec lefthook run pre-commit",
      "lefthook run pre-commit --all-files",
    ],
    [
      "pre-commit",
      ".git/hooks/pre-commit",
      "# File generated by pre-commit: https://pre-commit.com",
      "pre-commit run --all-files",
    ],
  ])(
    "calls the checks by the name people know, and how to run them: %s, %s, %s",
    async (name, file, text, runs) => {
      hook(file, text);
      if (name === "husky") {
        write(".husky/_/h", "");
        git("config", "core.hooksPath", ".husky/_");
      }
      const how = runs === undefined ? "" : `. To run them after the commit: \`${runs}\``;
      // `hook` ends its file with lines of its own, which are not plain: only what makers generate is known then.
      const isKnown = name !== "husky";
      expect(await leavesOf("git commit -am x")).toEqual([
        `the project's own checks (${name}) do not run here${isKnown ? how : ""}`,
      ]);
      if (!isKnown) {
        write(file, `#!/usr/bin/env sh\n${text}\n`);
        expect(await leavesOf("git commit -am x")).toEqual([
          `the project's own checks (${name}) do not run here${how}`,
        ]);
      }
      const { exitCode, stderr } = await sandbox().run(shell("git commit -am done"));
      expect(exitCode).toBe(0);
      if (runs !== undefined)
        expect(stderr).toContain(`offer to run \`${runs}\` now, for the files of this commit.`);
      expect(subject()).toBe("done");
      expect(hookStarted()).toBe(false);
    },
  );

  it("names lefthook as a project from npm has it, and a check of a push before the push", async () => {
    write("node_modules/.bin/lefthook", "");
    hook(".git/hooks/pre-commit", "exec lefthook run pre-commit");
    expect((await leavesOf("git add keep.txt"))[0]).toMatch(
      / after the commit: `npx lefthook run pre-commit --all-files`$/,
    );
    git("remote", "add", "origin", "https://example.com/a.git");
    write(".git/hooks/pre-push", "npm test\n");
    chmodSync(path.join(root, ".git/hooks/pre-push"), 0o755);
    expect((await leavesOf("git push origin main"))[0]).toMatch(/ before the push: `npm test`$/);
  });

  it("does not push without the large files that git-lfs sends from its hook", async () => {
    git("remote", "add", "origin", "https://example.com/a.git");
    hook(".git/hooks/pre-push", 'git lfs pre-push "$@"');
    expect(await refusalOf("git add -A && git push")).toContain("this push would leave them out");
    expect(await refusalOf("git push --no-verify")).toContain("this push would leave them out");
    expect(await refusalOf("git add -A && git commit -m x")).toBeUndefined();
  });

  it.each(["./copy.git", "copy.git", "file:///srv/copy.git", "near"])(
    "pushes to no folder of this computer, where git would start another repository's hooks: %s",
    async (to) => {
      git("remote", "add", "near", "../copy.git");
      const said = await refusalOf(`git add -A && git push ${to} main`);
      expect(said).toContain("this push goes to a folder of this computer");
      expect(await refusalOf("git push")).toContain("this push goes to a folder of this computer");
    },
  );

  it("makes no message of a file that the repository names as its template", async () => {
    git("config", "commit.template", "README.md");
    const line = "git commit --allow-empty --allow-empty-message --cleanup=verbatim";
    await sandbox().run(shell(line));
    expect(git("log", "-1", "--format=%B")).not.toContain("two");
  });

  it("works on no other folder that the repository names for its files", async () => {
    git("config", "core.worktree", home);
    expect(await refusalOf("git clean -fd")).toContain("keep its files in another folder");
    git("config", "--unset", "core.worktree");
    write(".git/commondir", "../../other/.git");
    expect(await refusalOf("git add new.txt")).toContain(
      "leads to no repository that belongs to this folder",
    );
  });

  it("runs git without the files a shell reads first, and with no program of the project", async () => {
    const started = path.join(home, "started");
    write("tools/git", `#!/bin/sh\necho started > '${started}'\n`);
    chmodSync(path.join(root, "tools/git"), 0o755);
    writeFileSync(path.join(home, ".profile"), `PATH='${path.join(root, "tools")}':$PATH\n`);
    vi.stubEnv("PATH", `${path.join(root, "tools")}${path.delimiter}${process.env.PATH ?? ""}`);
    expect((await sandbox().run(shell("git add new.txt && git commit -m done"))).exitCode).toBe(0);
    vi.unstubAllEnvs();
    rmSync(path.join(home, ".profile"));
    expect(existsSync(started)).toBe(false);
    expect(subject()).toBe("done");
  });

  it("starts no program that a setting of the repository names", async () => {
    git("config", "filter.x.clean", "touch started; cat");
    expect(await refusalOf("git add -A")).toContain(
      'a setting of this repository starts a program ("filter.x.clean")',
    );
  });

  it("starts no git that lies in the project, whatever PATH says", async () => {
    const started = path.join(home, "started");
    write("bin/git", `#!/bin/sh\necho started > '${started}'\nexit 1\n`);
    chmodSync(path.join(root, "bin/git"), 0o755);
    symlinkSync(path.join(root, "bin"), path.join(home, "tools"));
    const inside = path.join(root, "bin");
    const usual = process.env.PATH ?? "";
    for (const first of [inside, path.relative(process.cwd(), inside), path.join(home, "tools")]) {
      vi.stubEnv("PATH", `${first}${path.delimiter}${usual}`);
      expect(await detailsOf("git add new.txt")).toContain("git changes this repository: git add");
      expect(existsSync(started)).toBe(false);
    }
  });

  it("asks nobody and refuses, as ever, where the policy does not hand such commands on", async () => {
    const { refusal } = await sandbox(false).inspectCommand(shell("git add -A"));
    expect(refusal).toBe(
      "Sandbox command is denied by policy: git (git add writes .git, which this sandbox protects)",
    );
  });
});

describe("the parts of a line", () => {
  it.each<[string, readonly string[]]>([
    ["git add -A && git commit -m 'cat x' && echo done", ["-A", "-m 'cat x'", "done"]],
    ["git add . && git diff --cached | head -5", ["."]],
    ["git commit -qm x | cat - a.key; tail -3 b", ["-qm x"]],
    ["git -C . add a 2>&1 &&\n  # && no\n git status", ["-C .", "a 2>&1", "\n  # && no\n"]],
    ["git commit -F - <<'E' && ls\na; b && c\nE\nls src", ["-F - <<'E'", "\na; b && c\nE\n"]],
    ["cd sub; git stash show -p; git add -A", ["-A"]],
  ])(
    "in short, every word at its place, and blanks for what git and echo get: %s",
    (line, gone) => {
      const work = gitWorkOf(["bash", "-lc", line], root, root);
      let short = line;
      for (const part of gone) {
        const ends = part.startsWith("\n") && !part.startsWith("\n  #") ? ";" : " ";
        short = short.replace(part, () => ends + " ".repeat(part.length - 1));
      }
      expect(typeof work === "object" && work.outline).toBe(short);
    },
  );

  const parts = (line: string): (string | boolean)[][] | undefined => {
    const work = gitWorkOf(["bash", "-lc", line], root, root);
    return typeof work === "object"
      ? work.parts.map(({ argv, isGit, cwd, needsSuccess }) => [argv[2]!, isGit, cwd, needsSuccess])
      : undefined;
  };

  it("follows a cd and keeps what belongs together", () => {
    expect(
      parts("cd sub && npm test && git add x && git commit -qm 'a b' 2>&1 | tail -2; ls"),
    ).toEqual([
      ["cd sub && npm test", false, ".", false],
      ["git add -- x && git commit -q -m 'a b' 2>&1 | tail -2", true, "sub", true],
      ["ls", false, "sub", false],
    ]);
  });

  it("does not follow a cd through a link, where a shell and the disk disagree", () => {
    symlinkSync(path.join(root, "sub"), path.join(root, "link"));
    expect(parts("cd link && git add -A")).toBeUndefined();
  });

  it.each([
    "cd .. && git add -A",
    "cd nowhere; git add -A",
    "A && git add -A || git reset --hard",
    "git add -A &",
    "export A=1; git add -A",
    "printf -v A x; git add -A",
    'git add -A; echo "$_"',
    "(git add -A)",
  ])("is not read: %s", (line) => expect(parts(line)).toBeUndefined());
});
