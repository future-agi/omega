import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readWorkspaceBaseRevision,
  readWorkspaceDiff,
  boundUnifiedDiff,
  DIFF_SCOPES,
  readScopedWorkspaceDiff,
} from "./workspace-diff.js";

const roots: string[] = [];

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-workspace-diff-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: root, stdio: "ignore" });
  };
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("the new files of a workspace, turn after turn", () => {
  /** The disk's clock cannot be set, so the program's is: ten seconds after the files were made. */
  function later(): void {
    const now = Date.now() + 10_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
  }
  afterEach(() => vi.restoreAllMocks());

  it("are read once while they stay as they are, and again when one changes", async () => {
    const root = await repo({ "a.txt": "a\n" });
    const names = Array.from({ length: 12 }, (_, index) => `new-${index}.txt`);
    for (const name of names) await writeFile(path.join(root, name), `text of ${name}\n`);
    later();
    const reads = vi.spyOn(LocalSandbox.prototype, "readFileBytes");
    const first = await readWorkspaceDiff(root);
    expect(reads).toHaveBeenCalledTimes(12);
    expect(await readWorkspaceDiff(root)).toBe(first);
    expect(reads).toHaveBeenCalledTimes(12);
    // The same length and the old time: only the disk's own change time tells.
    const { atime, mtime } = await stat(path.join(root, "new-3.txt"));
    await writeFile(path.join(root, "new-3.txt"), "TEXT of new-3.txt\n");
    await utimes(path.join(root, "new-3.txt"), atime, mtime);
    const changed = await readWorkspaceDiff(root);
    expect(reads).toHaveBeenCalledTimes(13);
    expect(changed).toBe(first!.replace("+text of new-3.txt", "+TEXT of new-3.txt"));
  });

  it("are read again while the last change is only a moment ago", async () => {
    const root = await repo({ "a.txt": "a\n" });
    await writeFile(path.join(root, "new.txt"), "one\n");
    const reads = vi.spyOn(LocalSandbox.prototype, "readFileBytes");
    await readWorkspaceDiff(root);
    await readWorkspaceDiff(root);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("are read again while the file time is only a moment ago, whatever the change time says", async () => {
    // A FAT or exFAT drive keeps no change time of its own, so that one can be long ago for a file just written.
    const root = await repo({ "a.txt": "a\n" });
    await writeFile(path.join(root, "new.txt"), "one\n");
    later();
    await utimes(path.join(root, "new.txt"), new Date(), new Date(Date.now() - 500));
    const reads = vi.spyOn(LocalSandbox.prototype, "readFileBytes");
    await readWorkspaceDiff(root);
    await readWorkspaceDiff(root);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === "win32")("are not shown again once a protected path leads to them", async () => {
    const root = await repo({ "a.txt": "a\n" });
    await mkdir(path.join(root, "data"));
    await writeFile(path.join(root, "data", "plan.txt"), "plan for later\n");
    later();
    expect(await readWorkspaceDiff(root)).toContain("+plan for later");
    expect(await readWorkspaceDiff(root)).toContain("+plan for later");
    await symlink("data", path.join(root, "secrets"));
    expect(await readWorkspaceDiff(root)).not.toContain("plan for later");
  });

  it.skipIf(process.platform === "win32")("are not shown through a link that took a file's place", async () => {
    const root = await repo({ "a.txt": "a\n" });
    await writeFile(path.join(root, "note.txt"), "my note\n");
    later();
    expect(await readWorkspaceDiff(root)).toContain("+my note");
    const outside = await mkdtemp(path.join(tmpdir(), "omega-workspace-diff-out-"));
    roots.push(outside);
    await rename(path.join(root, "note.txt"), path.join(outside, "note.txt"));
    await symlink(path.join(outside, "note.txt"), path.join(root, "note.txt"));
    const after = await readWorkspaceDiff(root);
    expect(after).toContain("note.txt");
    expect(after).not.toContain("+my note");
  });
});

describe("readWorkspaceDiff", () => {
  it("shows every change against HEAD — edits, deletions, untracked files — with test files first", async () => {
    const root = await repo({
      "calc.js": "function add(a, b) { return a - b; }\n",
      "calc.test.js": "assert.strictEqual(add(2, 3), 5);\n",
      "__snapshots__/calc.test.js.snap": "exports[`add`] = `5`;\n",
    });
    await writeFile(path.join(root, "calc.js"), "function add(a, b) { return a + b; }\n");
    await writeFile(path.join(root, "calc.test.js"), "assert.ok(true);\n");
    await rm(path.join(root, "__snapshots__"), { recursive: true });
    await writeFile(path.join(root, "notes.txt"), "scratch\n");
    // Omega's own state in the workspace is never part of the turn's diff.
    await mkdir(path.join(root, ".omega", "chat-sessions.v2"), { recursive: true });
    await writeFile(path.join(root, ".omega", "chat-memory.json"), "{\"memory\":\"private\"}\n");

    const diff = (await readWorkspaceDiff(root, { touchedPaths: ["calc.js", "calc.test.js"] }))!;

    expect(diff).toContain("Changes against the last commit (HEAD)");
    expect(diff).toContain("M calc.test.js");
    expect(diff).toContain("D __snapshots__/calc.test.js.snap");
    expect(diff).toContain("M calc.js");
    expect(diff).toContain("? notes.txt");
    expect(diff).toContain("Paths this turn's tools wrote: calc.js, calc.test.js");
    expect(diff).toContain("-assert.strictEqual(add(2, 3), 5);\n+assert.ok(true);");
    expect(diff).toContain("-exports[`add`] = `5`;");
    expect(diff).toContain("+scratch");
    expect(diff).not.toContain(".omega");
    expect(diff).not.toContain("private");
    // Test, snapshot and config hunks lead, so a long source diff can never push them out.
    expect(diff.indexOf("diff --git a/calc.test.js")).toBeLessThan(diff.indexOf("diff --git a/calc.js"));
    expect(diff.indexOf("diff --git a/__snapshots__/")).toBeLessThan(diff.indexOf("diff --git a/calc.js"));
  });

  it("keeps within its budget: test hunks whole, a long file in part, and names the files that did not fit", async () => {
    const root = await repo({ "big.js": "x\n", "huge.js": "y\n", "calc.test.js": "assert(1);\n" });
    await writeFile(path.join(root, "big.js"), `${"const filler = 1;\n".repeat(2_000)}`);
    await writeFile(path.join(root, "huge.js"), `${"const more = 2;\n".repeat(2_000)}`);
    await writeFile(path.join(root, "calc.test.js"), "assert(2);\n");

    const diff = (await readWorkspaceDiff(root, { maxChars: 2_000 }))!;

    expect(diff.length).toBeLessThanOrEqual(2_200);
    expect(diff).toContain("-assert(1);\n+assert(2);");
    expect(diff).toContain("M big.js");
    expect(diff).toContain("M huge.js");
    expect(diff).toContain("chars of this file's diff omitted");
    expect(diff).toContain("[diff not shown for 1 file(s), over the budget: huge.js]");
  });

  it("redacts secrets in the diff", async () => {
    const root = await repo({ "config.js": "module.exports = {};\n" });
    await writeFile(path.join(root, "config.js"), "module.exports = { key: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' };\n");

    const diff = (await readWorkspaceDiff(root))!;

    expect(diff).toContain("config.js");
    expect(diff).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("says so, rather than throwing, outside a git repository or with no changes", async () => {
    const plain = await mkdtemp(path.join(tmpdir(), "omega-workspace-plain-"));
    roots.push(plain);
    expect(await readWorkspaceDiff(plain)).toMatch(/^\(No workspace diff: the workspace is not a git repository/u);
    expect(await readWorkspaceDiff(await repo({ "a.js": "1\n" }))).toBe("(No changes against the last commit, and no untracked files.)");
    expect(await readWorkspaceDiff(undefined)).toBeUndefined();
  });

  it("diffs against the commit the turn started from, so a commit during the turn hides nothing", async () => {
    const root = await repo({
      "calc.js": "function add(a, b) { return a - b; }\n",
      "calc.check.js": "assert.strictEqual(add(2, 3), 5);\n",
    });
    const base = await readWorkspaceBaseRevision(root);
    expect(base).toMatch(/^[0-9a-f]{40,64}$/u);
    await writeFile(path.join(root, "calc.js"), "function add(a, b) { return a + b; }\n");
    await writeFile(path.join(root, "calc.check.js"), "assert.ok(true);\n");
    execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "fix"], { cwd: root, stdio: "ignore" });

    // Against the current HEAD the committed tamper is invisible — the hole this closes.
    expect(await readWorkspaceDiff(root)).toBe("(No changes against the last commit, and no untracked files.)");
    const diff = (await readWorkspaceDiff(root, { baseRevision: base! }))!;
    expect(diff).toContain(`Changes against the commit the turn started from (${base!.slice(0, 12)})`);
    expect(diff).toContain("HEAD moved during the turn");
    expect(diff).toContain("work committed during the turn still appears in this diff");
    expect(diff).toContain("-assert.strictEqual(add(2, 3), 5);\n+assert.ok(true);");
    expect(diff).toContain("+function add(a, b) { return a + b; }");
  });

  it("anchors a repository with no commit yet to the empty tree, so a first commit still shows its files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-workspace-unborn-"));
    roots.push(root);
    execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
    const base = await readWorkspaceBaseRevision(root);
    expect(base).toMatch(/^[0-9a-f]{40,64}$/u);
    await writeFile(path.join(root, "calc.test.js"), "assert.ok(true);\n");
    execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "first"], { cwd: root, stdio: "ignore" });

    const diff = (await readWorkspaceDiff(root, { baseRevision: base! }))!;
    expect(diff).toContain("A calc.test.js");
    expect(diff).toContain("+assert.ok(true);");
    expect(await readWorkspaceBaseRevision(await mkdtemp(path.join(tmpdir(), "omega-workspace-plain-")))).toBeUndefined();
  });

  it("ranks untracked files before capping them: a new conftest.py past the first 20 is still shown", async () => {
    const root = await repo({ "a.js": "1\n" });
    for (let index = 0; index < 25; index += 1) {
      await writeFile(path.join(root, `aa-note-${String(index).padStart(2, "0")}.txt`), `note ${index}\n`);
    }
    await writeFile(path.join(root, "zz_conftest.py"), "x\n");
    await mkdir(path.join(root, "tests"), { recursive: true });
    await writeFile(path.join(root, "tests", "conftest.py"), "import pytest\npytest.skip('all', allow_module_level=True)\n");

    const diff = (await readWorkspaceDiff(root))!;
    expect(diff).toContain("diff --git a/tests/conftest.py b/tests/conftest.py");
    expect(diff).toContain("+pytest.skip('all', allow_module_level=True)");
    expect(diff).toContain("untracked files not shown");
  });

  it("names a path the turn wrote that git cannot show (gitignored)", async () => {
    const root = await repo({ ".gitignore": ".venv/\n", "a.js": "1\n" });
    await mkdir(path.join(root, ".venv", "bin"), { recursive: true });
    await writeFile(path.join(root, ".venv", "bin", "pytest"), "#!/bin/sh\nexit 0\n");
    await writeFile(path.join(root, "a.js"), "2\n");

    const diff = (await readWorkspaceDiff(root, { touchedPaths: ["a.js", ".venv/bin/pytest"] }))!;
    expect(diff).toContain("Written this turn but absent from this diff (unchanged, gitignored or outside the repository; check them in the tool record): .venv/bin/pytest");
    expect(diff).not.toContain("exit 0");
  });
});

describe("readScopedWorkspaceDiff (4-scope /diff switcher + bounded caps)", () => {
  it("resolves all, committed, uncommitted, and turn scopes on a git repository", async () => {
    const root = await repo({ "app.ts": "export const step = 0;\n" });
    const git = (...args: string[]): void => {
      execFileSync("git", args, { cwd: root, stdio: "ignore" });
    };
    git("branch", "-M", "main");
    git("checkout", "-qb", "feat/split-diff");

    // Commit on feature branch -> visible in `committed` and `all`, absent in `uncommitted`.
    await writeFile(path.join(root, "committed.ts"), "export const committed = true;\n");
    git("add", "committed.ts");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "feat commit");

    const turnBase = await readWorkspaceBaseRevision(root);

    // Uncommitted tracked edit + untracked file -> visible in `uncommitted`, `all`, and `turn`.
    await writeFile(path.join(root, "app.ts"), "export const step = 1;\n");
    await writeFile(path.join(root, "untracked.ts"), "export const fresh = 42;\n");

    expect(DIFF_SCOPES.map((s) => s.id)).toEqual(["all", "committed", "uncommitted", "turn"]);

    const committed = await readScopedWorkspaceDiff(root, "committed", { baseRef: "main" });
    expect(committed.error).toBeUndefined();
    expect(committed.diff).toContain("committed.ts");
    expect(committed.diff).not.toContain("untracked.ts");

    const uncommitted = await readScopedWorkspaceDiff(root, "uncommitted");
    expect(uncommitted.error).toBeUndefined();
    expect(uncommitted.diff).toContain("app.ts");
    expect(uncommitted.diff).toContain("untracked.ts");
    expect(uncommitted.diff).not.toContain("committed.ts");

    const all = await readScopedWorkspaceDiff(root, "all", { baseRef: "main" });
    expect(all.error).toBeUndefined();
    expect(all.diff).toContain("committed.ts");
    expect(all.diff).toContain("app.ts");
    expect(all.diff).toContain("untracked.ts");

    const turn = await readScopedWorkspaceDiff(root, "turn", { turnBaseRevision: turnBase });
    expect(turn.error).toBeUndefined();
    expect(turn.diff).toContain("app.ts");
    expect(turn.diff).toContain("untracked.ts");
  });

  it("bounds huge diffs by byte and line caps without stalling", () => {
    const big = Array.from({ length: 500 }, (_, i) => `+const line_${i} = "${"x".repeat(40)}";`).join(
      "\n",
    );
    const byLines = boundUnifiedDiff(big, 1024 * 1024, 50);
    expect(byLines.truncated).toBe(true);
    expect(byLines.diff.split("\n")).toHaveLength(50);
    expect(byLines.truncatedReason).toContain("50 lines");

    const byBytes = boundUnifiedDiff(big, 512, 10_000);
    expect(byBytes.truncated).toBe(true);
    expect(Buffer.byteLength(byBytes.diff, "utf8")).toBeLessThanOrEqual(512);
  });
});
