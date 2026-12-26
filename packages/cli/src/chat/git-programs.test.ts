import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exportBackgroundWorktreePatch,
  ignoredInWorktree,
  prepareBackgroundWorktree,
  reasonToKeepWorktree,
  summarizeBackgroundWorktree,
} from "./background-worktrees.js";
import { computeReviewDiff } from "./git-diff.js";
import { execGit } from "./git-exec.js";
import { createRewindCheckpointStore } from "./rewind-checkpoints.js";
import { readWorkspaceDiff } from "./tui/workspace-diff.js";
import { collectWorkspaceDiffStats } from "./verify-tree.js";

/** Real git, real repositories; every program leaves a line in `ran/<name>` when git starts it. */
let root: string;
let workspace: string;
/** Git runs hooks named in its settings since 2.54. */
const NAMED_HOOKS =
  Number(/ 2\.(\d+)/u.exec(execFileSync("git", ["--version"], { encoding: "utf8" }))?.[1]) >= 54;
const HAS_LFS = spawnSync("git", ["lfs", "version"]).status === 0;
/** Git asks a filter about a file whose size is as it was. */
const SAME_SIZE = "LIB\n";

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-git-programs-")));
  vi.stubEnv("TMPDIR", root);
  // Where a lane's checkout lies, so its summary can be asked too.
  workspace = path.join(root, "omega-chat-worktrees", "repository", "session", "work");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(path.join(root, "ran"));
  writeFileSync(
    path.join(root, "gitconfig"),
    '[user]\n\tname = t\n\temail = t@example.invalid\n[protocol "file"]\n\tallow = always\n',
  );
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
const omega = (...args: string[]): Promise<string> =>
  execGit(args, { cwd: workspace, timeoutMs: 20_000 });
const ran = (name: string): boolean => existsSync(path.join(root, "ran", name));
const write = (name: string, text: string): void => writeFileSync(path.join(workspace, name), text);

/** A program that leaves its mark, then does `then`. Its path has forward slashes: Git starts it through a shell, on Windows too. */
function program(name: string, then = "cat", folder = path.join(root, "bin")): string {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name);
  writeFileSync(file, `#!/bin/sh\necho x >> '${path.join(root, "ran", name)}'\n${then}\n`);
  chmodSync(file, 0o755);
  return file.replaceAll("\\", "/");
}

function repository(directory: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(directory, { recursive: true });
  git(directory, "init", "-q");
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(directory, name), text);
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "start");
}

/** A hook in the settings; `git config` is the same in every version. */
function nameHook(directory: string, name: string, command: string, ...where: string[]): void {
  git(directory, "config", ...where, `hook.${name}.command`, command);
  for (const event of ["post-index-change", "reference-transaction", "post-checkout"])
    git(directory, "config", ...where, "--add", `hook.${name}.event`, event);
}

/** A workspace with the submodule `lib`, both with a change. */
function withSubmodule(): void {
  repository(path.join(root, "source"), { "lib.txt": "lib\n" });
  repository(workspace, { "base.txt": "base\n" });
  git(workspace, "submodule", "add", "-q", path.join(root, "source"), "lib");
  git(workspace, "commit", "-qm", "lib");
  write("base.txt", "base\nmore\n");
  write("lib/lib.txt", SAME_SIZE);
}

/** Each of Omega's calls that reads a folder, and what it says. */
async function read() {
  const review = await computeReviewDiff(workspace, { mode: "uncommitted" } as Parameters<
    typeof computeReviewDiff
  >[1]);
  return {
    review: review.ok ? review.diff : review.reason,
    changes: (await collectWorkspaceDiffStats(workspace)).map(
      ({ path: file, added }) => `${file} +${added}`,
    ),
    turn: await readWorkspaceDiff(workspace),
    lane: await summarizeBackgroundWorktree({
      path: workspace,
      branch: "x",
      baseRef: "HEAD",
    } as Parameters<typeof summarizeBackgroundWorktree>[0]),
    kept: await reasonToKeepWorktree({ worktree: { path: workspace }, uncommittedSaved: true }),
    ignored: await ignoredInWorktree(workspace),
    patch: await exportBackgroundWorktreePatch({
      workspaceRoot: root,
      taskId: "x",
      worktree: { path: workspace },
    }),
  };
}

describe("Git LFS set up in the project", () => {
  const LFS = 'case "$1" in clean) printf "pointer %s\\n" "$(wc -c | tr -d " ")";; *) cat;; esac';
  const setUp = (command = "git-lfs clean -- %f"): void => {
    repository(workspace, { "big.bin": "big\n", ".gitattributes": "*.bin filter=lfs\n" });
    git(workspace, "config", "filter.lfs.clean", command);
    git(workspace, "config", "filter.lfs.smudge", "git-lfs smudge -- %f");
    git(workspace, "config", "filter.lfs.required", "true");
    write("big.bin", "0123456789");
  };
  const add = (): Promise<string> =>
    omega("add", "-A").then(
      () => git(workspace, "show", ":big.bin"),
      (error: Error) => error.message,
    );

  it("keeps working", async () => {
    program("git-lfs", LFS);
    vi.stubEnv("PATH", `${path.join(root, "bin")}:${process.env.PATH}`);
    setUp();
    expect(await omega("diff", "HEAD")).toContain("+pointer 10");
    expect(await add()).toBe("pointer 10\n");
  });
});

describe("the programs of the person's own git settings keep running", () => {
  /** What Omega's calls say is what git prints without Omega. */
  const same = async (names: readonly string[]): Promise<void> => {
    const review = git(workspace, "diff", "HEAD");
    const status = git(workspace, "status", "--short", "--untracked-files=normal").trim();
    rmSync(path.join(root, "ran"), { recursive: true });
    mkdirSync(path.join(root, "ran"));
    const said = await read();
    expect({ review: said.review, status: said.lane.status }).toEqual({ review, status });
    for (const name of names) expect({ [name]: ran(name) }).toEqual({ [name]: true });
  };

  it("a filter and a text view", async () => {
    repository(workspace, {
      "big.bin": "pointer 4\n",
      ".gitattributes": "*.bin filter=big\n*.txt diff=upper\n",
      "a.txt": "a\n",
    });
    git(
      workspace,
      "config",
      "--global",
      "filter.big.clean",
      program("big", 'printf "pointer %s\\n" "$(wc -c | tr -d " ")"'),
    );
    git(workspace, "config", "--global", "filter.big.required", "true");
    git(
      workspace,
      "config",
      "--global",
      "diff.upper.textconv",
      program("upper", 'tr a-z A-Z < "$1"'),
    );
    write("big.bin", "0123456789");
    write("a.txt", "a\nb\n");
    await same(["big", "upper"]);
  });

  it("an external diff", async () => {
    repository(workspace, { "base.txt": "base\n" });
    git(workspace, "config", "--global", "diff.external", program("difft", 'echo "mine: $1"'));
    write("base.txt", "base\nmore\n");
    await same(["difft"]);
  });

  it("the hooks of the person's own hooks folder", async () => {
    repository(workspace, { "base.txt": "base\n" });
    git(workspace, "config", "--global", "core.hooksPath", path.join(root, "hooks"));
    program("post-checkout", "true", path.join(root, "hooks"));
    nameHook(workspace, "mine", program("mine", "true"), "--global");
    expect(
      await prepareBackgroundWorktree({ workspaceRoot: workspace, sessionId: "s", taskId: "t" }),
    ).toMatchObject({ ok: true });
    expect({ folder: ran("post-checkout"), mine: ran("mine") }).toEqual({
      folder: true,
      mine: NAMED_HOOKS,
    });
  });

  it("a changed submodule is shown as git shows it", async () => {
    withSubmodule();
    expect(git(workspace, "diff", "HEAD")).toMatch(/\+Subproject commit [0-9a-f]+-dirty/u);
    await same([]);
  });
});

it("one question about a lane reads the settings of its project once", async () => {
  repository(workspace, { "base.txt": "base\n" });
  write("base.txt", "base\nmore\n");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const calls = path.join(root, "calls");
  const shim = program("git", `echo "$*" >> '${calls}'\nexec '${real}' "$@"`);
  vi.stubEnv("PATH", `${path.dirname(shim)}:${process.env.PATH}`);
  const readings = async (ask: () => Promise<unknown>): Promise<number> => {
    writeFileSync(calls, "");
    await ask();
    return readFileSync(calls, "utf8").match(/ config .*--list$/gmu)?.length ?? 0;
  };
  const worktree = { path: workspace };
  expect(await readings(() => reasonToKeepWorktree({ worktree, uncommittedSaved: true }))).toBe(1);
  expect(
    await readings(() =>
      exportBackgroundWorktreePatch({ workspaceRoot: root, taskId: "x", worktree }),
    ),
  ).toBe(1);
});

it.skipIf(!HAS_LFS)("Git LFS leaves no file in the project", async () => {
  repository(workspace, { "base.txt": "base\n" });
  for (const [name, value] of [
    ["clean", "git-lfs clean -- %f"],
    ["process", "git-lfs filter-process"],
    ["required", "true"],
  ])
    git(workspace, "config", "--global", `filter.lfs.${name}`, value!);
  write(".gitattributes", "*.dat filter=lfs\n");
  write("big.dat", "0123456789");
  // Git LFS keeps its objects in `.git/lfs`.
  const files = () =>
    [workspace, path.join(workspace, ".git", "hooks")].map((directory) =>
      readdirSync(directory).sort(),
    );
  const before = files();
  await omega("add", "-A");
  await omega("commit", "-qm", "data");
  expect(git(workspace, "show", "HEAD:big.dat")).toContain("version https://git-lfs");
  expect(files()).toEqual(before);
});

it("a checkpoint of many files reads the settings as often as one of a few", async () => {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const calls = path.join(root, "calls");
  const shim = program("git", `echo "$*" >> '${calls}'\nexec '${real}' "$@"`);
  vi.stubEnv("PATH", `${path.dirname(shim)}:${process.env.PATH}`);
  const readings: number[] = [];
  for (const count of [3, 200]) {
    const directory = path.join(root, `files-${count}`);
    const files = Object.fromEntries(
      Array.from({ length: count }, (_, at) => [`${at}.txt`, `${at}\n`]),
    );
    repository(directory, files);
    writeFileSync(calls, "");
    const store = createRewindCheckpointStore({ workspaceRoot: directory });
    expect((await store.captureCheckpoint({ label: "turn" })).backend).toBe("git");
    readings.push(readFileSync(calls, "utf8").match(/ config .*--list$/gmu)?.length ?? 0);
  }
  expect(readings[1]).toBe(readings[0]);
});

/** A git call outside `execGit` has to say why the project's programs cannot run in it. */
it("no direct git call in the source leaves the project's programs on", () => {
  const source = path.resolve(import.meta.dirname, "..");
  const allowed = [
    "code-worker-patch-capture-persistence.ts", // switches them off itself
    "chat/git-exec.ts", // passes what the guard returned
    "hub/hub-source.ts", // `rev-parse` in a clone Omega made
    "update/checkout-in-the-way.ts",
    "update/checkout-rollback.ts",
    "update/git-update.ts", // Omega's own checkout
  ];
  const direct = readdirSync(source, { recursive: true, encoding: "utf8" })
    .map((file) => file.split(path.sep).join("/"))
    .filter(
      (file) =>
        /\.tsx?$/u.test(file) && !/\.test(-helper)?\.tsx?$/u.test(file) && !allowed.includes(file),
    )
    .flatMap((file) =>
      [
        ...readFileSync(path.join(source, file), "utf8").matchAll(
          // Only these read no object.
          /\(\s*"git",(?!\s*\[\s*\.\.\.NO_GIT_PROGRAMS,\s*("rev-parse"|"remote"|[^;]*?\.\.\.NO_GIT_FETCH\b))/gu,
        ),
      ].map(({ index }) => `${file}: ${index}`),
    );
  expect(direct).toEqual([]);
});
