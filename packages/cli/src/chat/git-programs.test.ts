import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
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
import { prepareChatWorktree } from "./chat-worktree.js";
import { computeReviewDiff } from "./git-diff.js";
import { execGit } from "./git-exec.js";
import type { GitProgramRefusal } from "./git-programs.js";
import { createRewindCheckpointStore } from "./rewind-checkpoints.js";
import { readWorkspaceDiff } from "./tui/workspace-diff.js";
import { dreamScheduleHeld } from "../project-data-gate.js";
import { collectWorkspaceDiffStats } from "./verify-tree.js";

/** Real git, real repositories; every program leaves a line in `ran/<name>` when git starts it. */
let root: string;
let workspace: string;
/** Git runs hooks named in its settings since 2.54. */
const NAMED_HOOKS =
  Number(/ 2\.(\d+)/u.exec(execFileSync("git", ["--version"], { encoding: "utf8" }))?.[1]) >= 54;
/** `git merge-tree --write-tree` came with 2.38. */
const MERGES_TREES =
  Number(/ 2\.(\d+)/u.exec(execFileSync("git", ["--version"], { encoding: "utf8" }))?.[1]) >= 38;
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

/** A program that leaves its mark, then does `then`. */
function program(name: string, then = "cat", folder = path.join(root, "bin")): string {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, name);
  writeFileSync(file, `#!/bin/sh\necho x >> '${path.join(root, "ran", name)}'\n${then}\n`);
  chmodSync(file, 0o755);
  return file;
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

/** Names a program for everything a git call can start, in the settings of the repository at `directory`. */
function nameProgramsIn(directory: string, driver = "planted"): void {
  git(directory, "config", "core.fsmonitor", program("monitor", "true"));
  git(directory, "config", "filter.planted.clean", program("filter"));
  git(directory, "config", "filter.planted.required", "true");
  git(directory, "config", "diff.external", program("external", "true"));
  git(directory, "config", `diff.${driver}.textconv`, program("textconv", 'cat "$1"'));
  // A submodule has these elsewhere.
  const settings = path.resolve(directory, git(directory, "rev-parse", "--git-dir").trim());
  mkdirSync(path.join(settings, "info"), { recursive: true });
  writeFileSync(path.join(settings, "info", "attributes"), `* filter=planted diff=${driver}\n`);
  nameHook(directory, driver, program("named", "true"));
  const hooks = path.join(settings, "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const hook of ["post-index-change", "post-checkout"])
    cpSync(program("hook", "true"), path.join(hooks, hook));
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

const NOTHING = {
  monitor: false,
  filter: false,
  external: false,
  textconv: false,
  hook: false,
  named: false,
};
const started = () => Object.fromEntries(Object.keys(NOTHING).map((name) => [name, ran(name)]));

describe("Omega's own git calls start no program that only the project names", () => {
  it.each([
    ["", "planted"],
    [" under an empty name", ""],
  ])("when they read the project%s, and a diff holds the files as they are", async (_how, name) => {
    repository(workspace, { "base.txt": "base\n" });
    nameProgramsIn(workspace, name);
    write("base.txt", "base\nmore\n");
    const said = await read();
    expect(started()).toEqual(NOTHING);
    for (const diff of [said.review, said.turn, said.lane.diffSummary])
      expect(diff).toContain("+more");
    expect(said.changes).toEqual(["base.txt +1"]);
    expect(said.patch).toBeUndefined();
  });

  it("when they prove the patch of a lane", async () => {
    repository(workspace, { "base.txt": "base\n" });
    nameProgramsIn(workspace);
    git(workspace, "config", "--remove-section", "filter.planted"); // with one, no file is stored
    writeFileSync(path.join(workspace, ".git", "info", "attributes"), "* diff=planted\n");
    write("base.txt", "base\nmore\n");
    const { patch } = await read();
    expect(readFileSync(patch!.path, "utf8")).toContain("+more");
    expect(started()).toEqual(NOTHING);
  });

  it("when git cannot say where a setting comes from", async () => {
    repository(workspace, { "base.txt": "base\n" });
    git(workspace, "config", "--global", "diff.own.textconv", program("own", 'cat "$1"'));
    git(workspace, "config", "filter.planted.clean", program("filter"));
    write(".gitattributes", "* filter=planted diff=own\n");
    write("base.txt", "BASE\n");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    program(
      "git",
      `case " $* " in *" --show-scope "*) exit 129;; esac\nexec '${real}' "$@"`,
      path.join(root, "old"),
    );
    vi.stubEnv("PATH", `${path.join(root, "old")}:${process.env.PATH}`);
    expect((await read()).review).toContain("+BASE");
    expect({ git: ran("git"), own: ran("own"), filter: ran("filter") }).toEqual({
      git: true,
      own: true,
      filter: false,
    });
  });

  it("nor one of a repository nested in it, however deep, and the rest is still reported", async () => {
    withSubmodule();
    const lib = path.join(workspace, "lib");
    repository(path.join(lib, "deep"), { "deep.txt": "deep\n" });
    git(lib, "add", "deep");
    git(lib, "commit", "-qm", "deep");
    writeFileSync(path.join(lib, "deep", "deep.txt"), "DEEP\n");
    nameProgramsIn(path.join(lib, "deep"));
    const said = await read();
    expect(started()).toEqual(NOTHING);
    expect(said.review).toContain("+more");
    expect(said.review).toContain("+Subproject commit");
    expect(said.changes).toEqual(expect.arrayContaining(["base.txt +1", "lib +1"]));
    expect(said.lane.status).toContain(" M lib");
    expect(said.kept).toBe("it holds a changed submodule or a repository of its own");
    expect(said.turn).toContain("M base.txt");
  });

  it("and a change only in a nested repository is reported, so its lane is kept", async () => {
    withSubmodule();
    git(workspace, "checkout", "-q", "base.txt");
    const lib = path.join(workspace, "lib");
    nameProgramsIn(lib);
    git(lib, "config", "credential.helper", "cache --timeout=3600");
    git(lib, "config", "lfs.extension.x.clean", program("filter"));
    const said = await read();
    expect(said.lane.status).toMatch(/^m lib$/u);
    for (const diff of [said.review, said.lane.diffSummary])
      expect(diff).toMatch(/\+Subproject commit [0-9a-f]+-dirty/u);
    expect(started()).toEqual(NOTHING);
    // Without a repository behind it git itself gives no answer, and that is not "no change".
    rmSync(path.join(lib, ".git"));
    writeFileSync(path.join(lib, ".git"), "gitdir: ../gone\n");
    await expect(omega("status", "--short")).rejects.toThrow();
  });

  it.runIf(process.platform === "linux")(
    "nor is one left out that git was not asked about",
    async () => {
      withSubmodule();
      git(workspace, "checkout", "-q", "base.txt");
      const move =
        "git config --global advice.addEmbeddedRepo false; git mv lib $(printf 'l\\377b')";
      execFileSync("sh", ["-c", `${move} && git commit -qm moved`], { cwd: workspace });
      await expect(omega("status", "--short")).rejects.toThrow("a name that is not UTF-8");
    },
  );

  it("nor one of a nested repository that only a commit holds", async () => {
    withSubmodule();
    git(workspace, "config", "diff.submodule", "diff");
    git(workspace, "rm", "-q", "--cached", "lib");
    nameProgramsIn(path.join(workspace, "lib"));
    const { review, turn } = await read();
    expect(`${review}${JSON.stringify(turn)}`).toContain("Subproject commit");
    expect(started()).toEqual(NOTHING);
  });

  it.runIf(MERGES_TREES)("when lanes are combined and a nested commit is missing", async () => {
    withSubmodule();
    const lib = path.join(workspace, "lib");
    const start = git(lib, "rev-parse", "HEAD").trim();
    let commit = "";
    for (const side of ["one", "two"]) {
      git(lib, "checkout", "-qf", "--detach", start);
      git(lib, "commit", "-q", "--allow-empty", "-m", side);
      commit = git(lib, "rev-parse", "HEAD").trim();
      git(workspace, "checkout", "-qB", side, "HEAD~0");
      if (side === "two") git(workspace, "reset", "-q", "--soft", "HEAD~1");
      git(workspace, "add", "lib");
      git(workspace, "commit", "-qm", side);
    }
    const objects = path.resolve(lib, git(lib, "rev-parse", "--git-path", "objects").trim());
    rmSync(path.join(objects, commit.slice(0, 2), commit.slice(2)));
    git(lib, "config", "extensions.partialClone", "origin");
    git(lib, "config", "remote.origin.url", "ssh://host.invalid/r");
    git(lib, "config", "remote.origin.promisor", "true");
    git(lib, "config", "core.sshCommand", program("ssh", "exit 1"));
    await omega("merge-tree", "--write-tree", "one", "two").catch(() => undefined);
    expect(ran("ssh")).toBe(false);
    execFileSync("sh", ["-c", `git -C '${workspace}' merge-tree --write-tree one two || true`], {
      stdio: "ignore",
    });
    expect(ran("ssh")).toBe(true); // git itself starts it
  });

  it("when a folder that is not trusted yet is asked about its dream schedule", async () => {
    repository(workspace, { "a.txt": "a\n" });
    for (const folder of [".omega", "out"]) {
      mkdirSync(path.join(workspace, folder));
      write(`${folder}/memory.json`, `"${folder}"\n`);
    }
    git(workspace, "add", "-A");
    git(workspace, "commit", "-qm", "memory");
    git(workspace, "sparse-checkout", "init", "--cone", "--sparse-index");
    git(workspace, "sparse-checkout", "set", "out");
    const tree = git(workspace, "rev-parse", "HEAD:.omega").trim();
    rmSync(path.join(workspace, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    write(".omega/memory.json.dream-schedule.json", "{}\n");
    git(workspace, "config", "extensions.partialClone", "origin");
    git(workspace, "config", "remote.origin.url", path.join(root, "nowhere"));
    git(workspace, "config", "remote.origin.promisor", "true");
    git(workspace, "config", "remote.origin.uploadpack", program("upload", "exit 1"));
    dreamScheduleHeld(path.join(workspace, ".omega", "memory.json"));
    expect(ran("upload")).toBe(false);
  });

  it("when the setting cannot be switched off: the call is not made", async () => {
    repository(workspace, { "base.txt": "base\n", ".gitattributes": "* filter=a=b\n" });
    git(workspace, "config", "filter.a=b.clean", program("filter"));
    write("base.txt", "BASE\n");
    await expect(omega("diff", "HEAD")).rejects.toThrow(/^Omega did not run git diff/u);
    expect(ran("filter")).toBe(false);
  });

  /** Says the project is a partial clone of `from` that lacks the object `name`. */
  const withoutObject = (name: string, from: string): void => {
    const missing = git(workspace, "rev-parse", name).trim();
    git(workspace, "config", "core.repositoryformatversion", "1");
    git(workspace, "config", "extensions.partialClone", "origin");
    git(workspace, "config", "remote.origin.url", from);
    git(workspace, "config", "remote.origin.promisor", "true");
    rmSync(path.join(workspace, ".git", "objects", missing.slice(0, 2), missing.slice(2)));
  };

  it("when an object is missing and git would fetch it", async () => {
    repository(workspace, { "base.txt": "base\n" });
    const blob = git(workspace, "rev-parse", "HEAD:base.txt").trim();
    withoutObject("HEAD:base.txt", root);
    git(workspace, "config", "remote.origin.uploadpack", program("filter", "exit 1"));
    write("base.txt", "base\nmore\n");
    await read();
    for (const args of [
      ["cat-file", "blob", blob],
      ["rev-list", "--objects", "HEAD"],
      ["worktree", "add", path.join(root, "copy")],
    ])
      await omega(...args).catch(() => undefined);
    await createRewindCheckpointStore({ workspaceRoot: workspace }).captureCheckpoint({
      label: "turn",
    });
    expect(started()).toEqual(NOTHING);
    // Git itself does start it.
    expect(() => git(workspace, "cat-file", "blob", blob)).toThrow();
    expect(ran("filter")).toBe(true);
  });

  it("when an object is missing and comes from another folder; a server of the person's choice still gives it", async () => {
    const files = { "base.txt": "base\n" };
    repository(workspace, files);
    repository(path.join(root, "source"), files);
    const blob = git(workspace, "rev-parse", "HEAD:base.txt").trim();
    git(path.join(root, "source"), "config", "uploadpack.allowAnySHA1InWant", "true");
    withoutObject("HEAD:base.txt", path.join(root, "source"));
    await expect(omega("cat-file", "blob", blob)).rejects.toThrow();
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
    expect(await omega("cat-file", "blob", blob)).toBe("base\n");
  });

  it("when git asks for a password: only the person's helper is asked", async () => {
    repository(workspace, { "base.txt": "base\n" });
    git(
      workspace,
      "config",
      "--global",
      "credential.helper",
      `!${program("own", "echo username=u")}`,
    );
    git(workspace, "config", "credential.helper", `!${program("filter", "true")}`);
    git(
      workspace,
      "config",
      "credential.https://example.invalid.helper",
      `!${program("hook", "true")}`,
    );
    // Git takes an alias for a helper it does not find.
    git(workspace, "config", "--add", "credential.helper", "planted");
    git(workspace, "config", "alias.credential-planted", `!${program("named", "true")}`);
    // One of the person's programs, which the project may choose.
    git(workspace, "config", "--add", "credential.helper", "theirs");
    program("git-credential-theirs", "true");
    vi.stubEnv("PATH", `${path.join(root, "bin")}:${process.env.PATH}`);
    const input = "protocol=https\nhost=example.invalid\n\n";
    // The person's helper does not know the password, so git goes on asking.
    await expect(
      execGit(["credential", "fill"], { cwd: workspace, timeoutMs: 20_000, input }),
    ).rejects.toThrow();
    expect({
      ...started(),
      own: ran("own"),
      theirs: ran("git-credential-theirs"),
    }).toEqual({ ...NOTHING, own: true, theirs: true });
  });

  it.each(["planted", ""])(
    "when a merge asks for driver %j: the file is in conflict",
    async (name) => {
      repository(workspace, { "base.txt": "base\n", ".gitattributes": `* merge=${name}\n` });
      const ours = git(workspace, "branch", "--show-current").trim();
      git(workspace, "config", `merge.${name}.driver`, program("driver", "true"));
      for (const branch of ["theirs", ours]) {
        git(workspace, "checkout", "-q", ...(branch === ours ? [ours] : ["-b", branch]));
        write("base.txt", `${branch}\n`);
        git(workspace, "commit", "-qam", branch);
      }
      await expect(omega("merge", "theirs")).rejects.toThrow();
      expect(git(workspace, "status", "--short")).toContain("UU base.txt");
      expect(ran("driver")).toBe(false);
    },
  );

  it("when a lane's checkout is made; the hooks run for a worktree the person asked for", async () => {
    repository(workspace, { "base.txt": "base\n" });
    nameProgramsIn(workspace);
    const lane = await prepareBackgroundWorktree({
      workspaceRoot: workspace,
      sessionId: "s",
      taskId: "t",
    });
    expect(lane).toMatchObject({ ok: true });
    expect(started()).toEqual(NOTHING);
    expect(await prepareChatWorktree({ workspaceRoot: workspace, name: "mine" })).toMatchObject({
      ok: true,
    });
    expect(started()).toEqual({ ...NOTHING, hook: true, named: NAMED_HOOKS });
  });

  it.each(["gitdir:**/worktrees/**", "onbranch:**"])(
    "when a setting applies only in the new checkout (%s)",
    async (condition) => {
      repository(workspace, { "base.txt": "base\n", ".gitattributes": "* filter=late\n" });
      const settings = path.join(workspace, ".git", "late");
      git(workspace, "config", `includeIf.${condition}.path`, "late");
      git(workspace, "config", "--file", settings, "include.path", "later");
      git(workspace, "config", "--file", `${settings}r`, "filter.late.smudge", program("filter"));
      git(workspace, "config", "--file", settings, "hook.late.command", program("named", "true"));
      git(workspace, "config", "--file", settings, "hook.late.event", "reference-transaction");
      // The first condition does not hold here, so only the new checkout would have the filter.
      const lane = () =>
        prepareBackgroundWorktree({ workspaceRoot: workspace, sessionId: "s", taskId: "t" });
      expect(await lane()).toMatchObject({
        ok: false,
        reason: expect.stringContaining("Omega did not run git worktree"),
      });
      expect(started()).toEqual(NOTHING);
      git(workspace, "config", "--file", `${settings}r`, "filter.late.smudge", "");
      expect(await lane()).toMatchObject({ ok: true });
      expect(started()).toEqual(NOTHING);
    },
  );

  it("when git cleans up after a call", async () => {
    repository(workspace, { "base.txt": "base\n" });
    git(workspace, "config", "gc.auto", "1");
    git(workspace, "config", "gc.autoDetach", "false");
    git(workspace, "config", "maintenance.autoDetach", "false");
    git(workspace, "config", "maintenance.strategy", "gc");
    git(workspace, "config", "gc.pruneExpire", "1.hour.ago");
    git(workspace, "config", "gc.recentObjectsHook", program("filter", "true"));
    const loose = path.join(workspace, ".git", "objects", "17");
    // Git counts the objects in this folder.
    const crowd = () => {
      for (let n = 0; !existsSync(loose) || readdirSync(loose).length < 4; n += 1) {
        const text = `${n}`;
        const name = createHash("sha1").update(`blob ${text.length}\0${text}`).digest("hex");
        if (!name.startsWith("17")) continue;
        write("loose", text);
        git(workspace, "hash-object", "-w", "loose");
        utimesSync(path.join(loose, name.slice(2)), 1e9, 1e9);
      }
      rmSync(path.join(workspace, "loose"));
    };
    crowd();
    const before = readdirSync(loose);
    await omega("commit", "--allow-empty", "-m", "one");
    expect(ran("filter")).toBe(false);
    expect(readdirSync(loose)).toEqual(expect.arrayContaining(before));
  });

  it("when /rewind keeps and restores a file: its bytes stay as they are", async () => {
    repository(workspace, {
      "big.bin": "big\n",
      ".gitattributes": "*.bin filter=lfs text eol=crlf\n",
    });
    nameProgramsIn(workspace);
    git(workspace, "config", "--global", "filter.lfs.clean", program("lfs", "echo pointer"));
    write("big.bin", "one\ntwo\r\n");
    const store = createRewindCheckpointStore({ workspaceRoot: workspace });
    expect((await store.captureCheckpoint({ label: "turn" })).backend).toBe("git");
    write("big.bin", "gone\n");
    expect(await store.restoreRewind(1, { dryRun: false })).toMatchObject({ applied: true });
    expect(readFileSync(path.join(workspace, "big.bin"), "utf8")).toBe("one\ntwo\r\n");
    expect({ ...started(), lfs: ran("lfs") }).toEqual({ ...NOTHING, lfs: false });
  });
});

describe("a project's own filter that git needs to store a file", () => {
  beforeEach(() => {
    repository(workspace, { "a.ipynb": "a\n", ".gitattributes": "*.ipynb filter=strip\n" });
    git(workspace, "config", "filter.strip.clean", `${program("strip", "tr a-z A-Z")} -t 'x y'`);
    git(workspace, "config", "filter.strip.required", "true");
    write("a.ipynb", "b\n");
  });
  const refusal = async (...args: string[]): Promise<string> =>
    omega(...args).then(
      () => "made",
      (error: Error) => error.message,
    );

  it("stops the call before anything is written, and the command it names once solves it", async () => {
    const add = () =>
      omega("add", "-A").then(
        () => "made",
        (error: GitProgramRefusal) => error.tell(),
      );
    // A refusal that nobody reads does not count as told.
    await refusal("add", "-A");
    const first = await add();
    expect(first).toMatch(
      /^Omega did not run git add: .* git config --global 'filter\.strip\.clean' /u,
    );
    expect(await add()).not.toContain("--global");
    expect(git(workspace, "diff", "--cached", "--name-only")).toBe("");
    expect(ran("strip")).toBe(false);

    execFileSync("sh", ["-c", first.slice(first.indexOf("git config --global"))]);
    expect(await add()).toBe("made");
    expect(git(workspace, "show", ":a.ipynb")).toBe("B\n");
  });

  it.each([
    ["commit", "-qam", "x"],
    ["hash-object", "-w", "a.ipynb"],
  ])("stops git %s too", async (...args) => {
    expect(await refusal(...args)).toContain("would get the wrong content");
    expect(readFileSync(path.join(workspace, "a.ipynb"), "utf8")).toBe("b\n");
    expect(git(workspace, "log", "--format=%s")).toBe("start\n");
    expect(ran("strip")).toBe(false);
  });

  it("is not needed for other files: they are stored", async () => {
    git(workspace, "config", "filter.strip.smudge", "cat");
    const forget = () => rmSync(path.join(root, "ran", "strip"), { force: true });
    git(workspace, "checkout", "--", "a.ipynb");
    forget(); // git itself, called by this test, starts it
    write(".gitattributes", "*.ipynb filter=strip\n*.md text\n");
    write("new.txt", "new\n");
    mkdirSync(path.join(workspace, "sub"));
    expect(await omega("-C", path.join(workspace, "sub"), "add", "-A")).toBe("");
    expect(ran("strip")).toBe(false);
    expect(git(workspace, "show", ":new.txt")).toBe("new\n");

    git(workspace, "reset", "-q");
    forget();
    write("new.ipynb", "new book\n");
    expect((await read()).patch).toBeUndefined();
    rmSync(path.join(workspace, "new.ipynb"));
    expect(readFileSync((await read()).patch!.path, "utf8")).toContain("+new\n");
    expect(ran("strip")).toBe(false);
    expect(git(workspace, "status", "--short")).toContain("?? new.txt");
  });

  it.each([[["write-tree"]], [["read-tree", "-m", "HEAD"]]])("git %s starts none", async (args) => {
    const index = path.join(workspace, ".git", "index");
    git(workspace, "config", "filter.strip.smudge", "cat");
    git(workspace, "checkout", "--", "a.ipynb");
    const later = new Date(Date.now() + 60_000);
    utimesSync(index, later, later);
    git(workspace, "rm", "-q", "--cached", ".gitattributes"); // the index has another tree than the last commit
    rmSync(path.join(root, "ran", "strip"), { force: true });
    // Git cannot know from the time whether a file changed after the index was written.
    const file = statSync(path.join(workspace, "a.ipynb")).mtime;
    utimesSync(index, file, file);
    await omega(...args);
    expect(ran("strip")).toBe(false);
  });

  it("is needed for a changed file next to the folder of the call", async () => {
    mkdirSync(path.join(workspace, "sub"));
    expect(await refusal("-C", path.join(workspace, "sub"), "add", "-A")).toContain(
      "would get the wrong content",
    );
    expect(ran("strip")).toBe(false);
  });

  it("is not needed to put an edit back: the file changes as it is on disk", async () => {
    await execGit(["apply", "-"], {
      cwd: workspace,
      timeoutMs: 20_000,
      input: "--- a/a.ipynb\n+++ b/a.ipynb\n@@ -1 +1 @@\n-b\n+c\n",
    });
    expect(readFileSync(path.join(workspace, "a.ipynb"), "utf8")).toBe("c\n");
    expect(ran("strip")).toBe(false);
  });
});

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

  it("is left out in a nested repository when the program comes from a folder of the project", async () => {
    withSubmodule();
    program("git-lfs", LFS, path.join(workspace, "bin"));
    vi.stubEnv("PATH", `${path.join(workspace, "bin")}:${process.env.PATH}`);
    const lib = path.join(workspace, "lib");
    git(lib, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    const attributes = git(lib, "rev-parse", "--git-path", "info/attributes").trim();
    mkdirSync(path.dirname(path.resolve(lib, attributes)), { recursive: true });
    writeFileSync(path.resolve(lib, attributes), "* filter=lfs\n");
    await omega("diff", "HEAD");
    expect(ran("git-lfs")).toBe(false);
  });

  it.each([
    ["the program comes from a folder of the project", "bin", undefined, undefined],
    ["the program comes from a relative folder", "bin", "bin", undefined],
    ["the command does more", undefined, undefined, "git-lfs clean -- %f; true"],
    ["Git LFS is told to start another program", undefined, undefined, undefined],
  ])("is left out when %s", async (_why, inside, entry, command) => {
    const folder = inside === undefined ? path.join(root, "bin") : path.join(workspace, inside);
    program("git-lfs", LFS, folder);
    vi.stubEnv("PATH", `${entry ?? folder}:${process.env.PATH}`);
    setUp(command);
    if (inside === undefined && command === undefined)
      git(workspace, "config", "lfs.extension.x.clean", "x");
    expect(await add()).toContain("Omega did not run git add");
    expect(ran("git-lfs")).toBe(false);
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
    // A project setting of the same name does not take its place.
    git(workspace, "config", "filter.big.clean", program("filter"));
    expect(await omega("diff", "HEAD")).toContain("+pointer 10");
    expect(ran("filter")).toBe(false);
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
    // The project takes the name, but not the person's program.
    git(workspace, "config", "hook.mine.command", program("named", "true"));
    expect(
      await prepareBackgroundWorktree({ workspaceRoot: workspace, sessionId: "s", taskId: "t" }),
    ).toMatchObject({ ok: true });
    expect({ folder: ran("post-checkout"), mine: ran("mine"), named: ran("named") }).toEqual({
      folder: true,
      mine: NAMED_HOOKS,
      named: false,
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

it("a repository nested beside the folder of a call is seen, whatever the person set for paths", async () => {
  withSubmodule();
  nameProgramsIn(path.join(workspace, "lib"));
  mkdirSync(path.join(workspace, "folder"));
  vi.stubEnv("GIT_LITERAL_PATHSPECS", "1");
  expect(await omega("-C", path.join(workspace, "folder"), "status", "--short")).toContain("lib");
  expect(readdirSync(path.join(root, "ran"))).toEqual([]);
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
