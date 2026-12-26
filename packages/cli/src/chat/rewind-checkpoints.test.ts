import { execFileSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatAgent } from "./agent-runtime.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import {
  assertWorkspaceConfinedPath,
  createRewindCheckpointMiddleware,
  createRewindCheckpointStore,
  rewindCheckpointStoreForApp,
  RewindWorkspaceConfinementError
} from "./rewind-checkpoints.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const dir = makeTempDir("omega-rewind-git-");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Omega Test"], { cwd: dir });
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("a /rewind of many files", () => {
  /** A repository of these files with a checkpoint, and the number of git calls so far. */
  async function checkpointed(files: Readonly<Record<string, string | Buffer>>, format = "sha1") {
    const repo = makeTempDir("omega-rewind-git-");
    execFileSync("git", ["init", "-q", `--object-format=${format}`], { cwd: repo });
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(repo, name), text);
    execFileSync("git", ["add", "-A"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "initial"], { cwd: repo });
    const store = createRewindCheckpointStore({ workspaceRoot: repo });
    await store.captureCheckpoint();
    store.noteUntrackedMutation!();
    return { repo, store };
  }
  const numbered = (count: number): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_, at) => [`${at}.txt`, `${at}\n`]));

  it.skipIf(process.platform === "win32")("makes as few git calls for 300 files as for 3", async () => {
    const counted = async (count: number): Promise<number[]> => {
      const files = numbered(count);
      const { repo, store } = await checkpointed(files);
      for (const name of Object.keys(files)) writeFileSync(path.join(repo, name), "changed\n");
      const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      const bin = makeTempDir("omega-rewind-bin-");
      const log = path.join(bin, "log");
      writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho >> '${log}'\nexec '${real}' "$@"\n`);
      chmodSync(path.join(bin, "git"), 0o755);
      vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
      const calls = async (run: () => Promise<{ readonly diff?: { readonly totalFilesChanged: number } }>): Promise<number> => {
        writeFileSync(log, "");
        expect((await run()).diff?.totalFilesChanged).toBe(count);
        return readFileSync(log, "utf8").length;
      };
      const found = [
        await calls(() => store.previewRewind(1, { includeUnscoped: true })),
        await calls(() => store.restoreRewind(1, { includeUnscoped: true })),
        await calls(() => store.redoLastRestore!())
      ];
      vi.unstubAllEnvs();
      return found;
    };
    expect(await counted(300)).toEqual(await counted(3));
  }, 60_000);

  it.each(["sha1", "sha256"])("gives back every changed or removed file byte for byte (%s ids)", async (format) => {
    const files = { ...numbered(5), "empty.txt": "", "twin.txt": "1\n", "no end.txt": "x", "bytes.bin": Buffer.from([0, 10, 255, 13, 10, 0]), "looks like an answer.txt": `${"0".repeat(40)} blob 3\nabc\n` };
    const { repo, store } = await checkpointed(files, format);
    for (const name of Object.keys(files).filter((name) => name !== "0.txt")) writeFileSync(path.join(repo, name), "changed\n");
    rmSync(path.join(repo, "twin.txt"));
    const { diff } = await store.restoreRewind(1, { includeUnscoped: true });
    expect([diff?.modified.length, diff?.added]).toEqual([Object.keys(files).length - 2, ["twin.txt"]]);
    for (const [name, text] of Object.entries(files)) expect(readFileSync(path.join(repo, name)).equals(Buffer.from(text))).toBe(true);
    // Nothing is left to change.
    expect(await store.restoreRewind(1, { includeUnscoped: true })).toMatchObject({ applied: false, reason: "no-file-changes" });
  });

  it("gives back more than one git answer may hold", async () => {
    const files = Object.fromEntries([1, 2, 3].map((at) => [`${at}.bin`, Buffer.alloc(15 * 1024 * 1024, at)]));
    const { repo, store } = await checkpointed(files);
    for (const name of Object.keys(files)) rmSync(path.join(repo, name));
    await store.restoreRewind(1, { includeUnscoped: true });
    for (const [name, bytes] of Object.entries(files)) expect(readFileSync(path.join(repo, name)).equals(bytes)).toBe(true);
  }, 60_000);

  it("changes no file when git no longer has one of them", async () => {
    const { repo, store } = await checkpointed(numbered(3));
    const id = execFileSync("git", ["rev-parse", "HEAD:1.txt"], { cwd: repo, encoding: "utf8" }).trim();
    for (const name of Object.keys(numbered(3))) writeFileSync(path.join(repo, name), "changed\n");
    rmSync(path.join(repo, ".git", "objects", id.slice(0, 2), id.slice(2)), { force: true });
    expect((await store.restoreRewind(1, { includeUnscoped: true }).catch(() => ({ applied: false }))).applied).toBe(false);
    for (const name of Object.keys(numbered(3))) expect(readFileSync(path.join(repo, name), "utf8")).toBe("changed\n");
  });
});

describe.skipIf(process.platform === "win32")("a save of files that git tracks", () => {
  const FILES = { "a.txt": "one\n", "b.txt": "b\n", "line\nbreak.txt": "c\n", "dir/d.bin": "\0\r\n" };

  /** What the file system says of itself. The temporary folder can be a memory disk, where every file is read at each save. */
  const fileSystem = (type: number): void => {
    const real = fs.statfsSync;
    vi.spyOn(fs, "statfsSync").mockImplementation(((folder: string) => Object.assign(real(folder), { type })) as typeof fs.statfsSync);
    syncBuiltinESMExports();
  };

  /** A repository, its store, the names git reads at each save, and a clock: a file has to be a minute old to count as unchanged. */
  function saves() {
    fileSystem(0xef53);
    const repo = initTempGitRepo();
    mkdirSync(path.join(repo, "dir"));
    for (const [name, text] of Object.entries(FILES)) writeFileSync(path.join(repo, name), text);
    writeFileSync(path.join(repo, ".gitattributes"), "* text=auto eol=crlf\n");
    execFileSync("git", ["add", "-A"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = makeTempDir("omega-rewind-bin-");
    const log = path.join(bin, "log");
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in\n*--stdin-paths*) tee -a '${log}' | '${real}' "$@";;\n*hash-object*) for last; do :; done; printf '%s\\n' "$last" >> '${log}'; exec '${real}' "$@";;\n*) exec '${real}' "$@";;\nesac\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = createRewindCheckpointStore({ workspaceRoot: repo });
    const later = (minutes: number): void => { vi.setSystemTime(Date.now() + minutes * 60_000); };
    const save = async () => {
      writeFileSync(log, "");
      const { treeOid } = await store.captureCheckpoint();
      const all = await createRewindCheckpointStore({ workspaceRoot: repo }).captureCheckpoint();
      expect(treeOid).toBe(all.treeOid); // a store without a save before it reads every file
      return treeOid!;
    };
    const read = async (): Promise<string[]> => {
      writeFileSync(log, "");
      await store.captureCheckpoint();
      return readFileSync(log, "utf8").split(`${repo}/`).slice(1).map((name) => name.trimEnd()).sort();
    };
    return { repo, store, later, save, read };
  }
  const ALL = [...Object.keys(FILES), ".gitattributes"].sort();

  it("reads a file again only when it changed", async () => {
    const { repo, later, save, read } = saves();
    later(5);
    expect(await read()).toEqual(ALL);
    expect(await read()).toEqual([]);
    writeFileSync(path.join(repo, "a.txt"), "two\n");
    later(5);
    expect(await read()).toEqual(["a.txt"]);
    expect(await read()).toEqual([]);
    await save();
  });

  it("reads a file again when its size and its date are as before", async () => {
    const { repo, store, later, read } = saves();
    const file = path.join(repo, "a.txt");
    later(5);
    await read();
    const { atime, mtime } = statSync(file);
    writeFileSync(file, "two\n");
    utimesSync(file, atime, mtime);
    later(5);
    expect(await read()).toEqual(["a.txt"]);
    // Another file takes the name.
    writeFileSync(`${file}.new`, "six\n");
    utimesSync(`${file}.new`, atime, mtime);
    renameSync(`${file}.new`, file);
    later(5);
    expect(await read()).toEqual(["a.txt"]);
    writeFileSync(file, "end\n");
    expect(await store.restoreRewind(1)).toMatchObject({ applied: true });
    expect(readFileSync(file, "utf8")).toBe("six\n");
  });

  it("reads a file that changed within the last minute at each save", async () => {
    const { later, read } = saves();
    expect(await read()).toEqual(ALL);
    expect(await read()).toEqual(ALL);
    later(5);
    expect(await read()).toEqual(ALL);
    expect(await read()).toEqual([]);
  });

  it("reads every file at each save where a change can keep its dates", async () => {
    const { later, read } = saves();
    fileSystem(0x01021994);
    later(5);
    expect(await read()).toEqual(ALL);
    expect(await read()).toEqual(ALL);
  });

  it("reads every file at each save where the change time only repeats the date", async () => {
    const { later, read } = saves();
    const real = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementation(((file: string, options?: { bigint: true }) => {
      const stat = real(file, options) as fs.BigIntStats;
      return Object.assign(stat, { ctimeMs: stat.mtimeMs, ctimeNs: stat.mtimeNs });
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    later(5);
    expect(await read()).toEqual(ALL);
    expect(await read()).toEqual(ALL);
  });

  it("gives up when git says nothing for the time limit, however many files there are", async () => {
    const repo = initTempGitRepo();
    for (let at = 0; at < 300; at += 1) writeFileSync(path.join(repo, `f${at}`), `${at}\n`);
    execFileSync("git", ["add", "-A"], { cwd: repo });
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = makeTempDir("omega-rewind-bin-");
    const hashing = (command: string): void => writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in\n*hash-object*) ${command};;\n*) exec '${real}' "$@";;\nesac\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const store = createRewindCheckpointStore({ workspaceRoot: repo, timeoutMs: 1_000 });
    hashing(`'${real}' "$@" | { n=0; while read -r id; do echo "$id"; n=$((n+1)); [ $((n % 100)) = 0 ] && sleep 0.7; done; true; }`);
    expect((await store.captureCheckpoint()).treeOid).toMatch(/^[0-9a-f]{40}$/u);
    hashing("sleep 30");
    writeFileSync(path.join(repo, "f1"), "new\n");
    const before = performance.now();
    await expect(store.captureCheckpoint()).rejects.toThrow("timed out after 1s");
    expect(performance.now() - before).toBeLessThan(5_000);
  });

  it("stores every file again when git has lost one, and once a day", async () => {
    const { repo, store, later, read } = saves();
    writeFileSync(path.join(repo, "dir/d.bin"), "in no commit\r\n");
    later(5);
    await read();
    execFileSync("git", ["prune", "--expire=now"], { cwd: repo });
    expect(await read()).toEqual(ALL);
    writeFileSync(path.join(repo, "dir/d.bin"), "gone");
    expect(await store.restoreRewind(1)).toMatchObject({ applied: true });
    expect(readFileSync(path.join(repo, "dir/d.bin"), "utf8")).toBe("in no commit\r\n");
    later(5);
    await read();
    later(25 * 60);
    expect(await read()).toEqual(ALL);
  });
});

describe("git-backed rewind checkpoints", () => {
  it("captures a git tree snapshot, previews unified diff on dry-run without mutating, and restores files cleanly", async () => {
    const repo = initTempGitRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "app.ts"), "export const version = 1;\nexport const stable = true;\n");
    writeFileSync(path.join(repo, "src", "legacy.ts"), "export const legacy = true;\n");
    writeFileSync(path.join(repo, ".gitignore"), "ignored.log\n");
    execFileSync("git", ["add", "src/app.ts", "src/legacy.ts", ".gitignore"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

    // Pre-existing untracked and gitignored files that must never be deleted on restore.
    writeFileSync(path.join(repo, "notes.txt"), "keep my personal notes\n");
    writeFileSync(path.join(repo, "ignored.log"), "keep ignored output\n");

    const store = createRewindCheckpointStore({ workspaceRoot: repo });
    const cp1 = await store.captureCheckpoint({ label: "turn-1" });

    expect(cp1.backend).toBe("git");
    expect(cp1.treeOid).toMatch(/^[0-9a-f]{40}$/u);
    expect(cp1.fileCount).toBe(3);
    expect(cp1.baselineUntrackedCount).toBe(1);

    // Verify the snapshot tree exists in git objects and real index stayed clean.
    const listedTree = execFileSync("git", ["ls-tree", "-r", "--name-only", cp1.treeOid!], { cwd: repo, encoding: "utf8" });
    expect(listedTree).toContain("src/app.ts");
    expect(listedTree).toContain("src/legacy.ts");
    expect(listedTree).not.toContain("notes.txt");

    // Simulate mutating turn: modify tracked file, delete tracked file, create new file.
    writeFileSync(path.join(repo, "src", "app.ts"), "export const version = 2;\nexport const stable = true;\n");
    rmSync(path.join(repo, "src", "legacy.ts"));
    writeFileSync(path.join(repo, "src", "created.ts"), "export const created = 42;\n");

    // Dry-run computes accurate diff preview without modifying any files.
    const preview = await store.previewRewind(1);
    expect(preview.applied).toBe(false);
    expect(preview.dryRun).toBe(true);
    expect(preview.checkpoint?.id).toBe(cp1.id);
    expect(preview.diff?.added).toEqual(["src/legacy.ts"]);
    expect(preview.diff?.modified).toEqual(["src/app.ts"]);
    expect(preview.diff?.deleted).toEqual(["src/created.ts"]);
    expect(preview.diff?.preservedUntracked).toEqual(["notes.txt"]);
    expect(preview.diff?.totalFilesChanged).toBe(3);
    expect(preview.diff?.unifiedDiff).toContain("--- a/src/app.ts");
    expect(preview.diff?.unifiedDiff).toContain("-export const version = 2;");
    expect(preview.diff?.unifiedDiff).toContain("+export const version = 1;");
    expect(preview.diff?.unifiedDiff).toContain("+++ b/src/legacy.ts");
    expect(preview.diff?.unifiedDiff).toContain("--- a/src/created.ts");

    // Confirm dry-run did not touch disk.
    expect(readFileSync(path.join(repo, "src", "app.ts"), "utf8")).toContain("version = 2");
    expect(existsSync(path.join(repo, "src", "legacy.ts"))).toBe(false);
    expect(existsSync(path.join(repo, "src", "created.ts"))).toBe(true);

    // Apply restore: modified restored, deleted recreated, post-checkpoint file removed, untracked + ignored preserved.
    const restored = await store.restoreRewind(1, { dryRun: false, trimTurns: false });
    expect(restored.applied).toBe(true);
    expect(restored.dryRun).toBe(false);
    expect(readFileSync(path.join(repo, "src", "app.ts"), "utf8")).toBe("export const version = 1;\nexport const stable = true;\n");
    expect(readFileSync(path.join(repo, "src", "legacy.ts"), "utf8")).toBe("export const legacy = true;\n");
    expect(existsSync(path.join(repo, "src", "created.ts"))).toBe(false);
    expect(readFileSync(path.join(repo, "notes.txt"), "utf8")).toBe("keep my personal notes\n");
    expect(readFileSync(path.join(repo, "ignored.log"), "utf8")).toBe("keep ignored output\n");
  });

  it("supports multi-turn rewind checkpoints while preserving pre-existing untracked files across turns", async () => {
    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, "app.txt"), "v0\n");
    execFileSync("git", ["add", "app.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "v0"], { cwd: repo });
    writeFileSync(path.join(repo, "preexisting.txt"), "untracked-before-session\n");

    const store = createRewindCheckpointStore({ workspaceRoot: repo });

    // Turn 1: edits app.txt to v1 and creates feature.txt.
    await store.captureCheckpoint({ label: "before-turn-1" });
    writeFileSync(path.join(repo, "app.txt"), "v1\n");
    writeFileSync(path.join(repo, "feature.txt"), "feature-v1\n");

    // Turn 2: edits app.txt to v2 and feature.txt to feature-v2.
    await store.captureCheckpoint({ label: "before-turn-2" });
    writeFileSync(path.join(repo, "app.txt"), "v2\n");
    writeFileSync(path.join(repo, "feature.txt"), "feature-v2\n");

    // Rewind 1 turn restores pre-Turn-2 (keeps Turn 1's edits and feature.txt v1).
    const r1 = await store.restoreRewind(1, { dryRun: false, trimTurns: false });
    expect(r1.applied).toBe(true);
    expect(readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("v1\n");
    expect(readFileSync(path.join(repo, "feature.txt"), "utf8")).toBe("feature-v1\n");
    expect(readFileSync(path.join(repo, "preexisting.txt"), "utf8")).toBe("untracked-before-session\n");

    // Rewind 2 turns restores pre-Turn-1 (reverts app.txt to v0 and removes feature.txt, keeps preexisting.txt).
    const r2 = await store.restoreRewind(2, { dryRun: false, trimTurns: true });
    expect(r2.applied).toBe(true);
    expect(readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("v0\n");
    expect(existsSync(path.join(repo, "feature.txt"))).toBe(false);
    expect(readFileSync(path.join(repo, "preexisting.txt"), "utf8")).toBe("untracked-before-session\n");
  });

  it("handles non-git workspace fallback with manifest snapshot, preview, and restore", async () => {
    const dir = makeTempDir("omega-rewind-nongit-");
    writeFileSync(path.join(dir, "config.json"), '{"mode":"initial"}\n');
    writeFileSync(path.join(dir, "unmanaged.txt"), "leave me alone\n");

    const store = createRewindCheckpointStore({ workspaceRoot: dir });
    const cp = await store.captureCheckpoint({ managedPaths: ["config.json"] });
    expect(cp.backend).toBe("manifest");
    expect(cp.treeOid).toBeUndefined();

    writeFileSync(path.join(dir, "config.json"), '{"mode":"broken"}\n');
    writeFileSync(path.join(dir, "unmanaged.txt"), "user updated this\n");

    const preview = await store.previewRewind(1);
    expect(preview.dryRun).toBe(true);
    expect(preview.diff?.backend).toBe("manifest");
    expect(preview.diff?.modified).toEqual(["config.json"]);
    expect(preview.diff?.preservedUntracked).toContain("unmanaged.txt");

    const restored = await store.restoreRewind(1);
    expect(restored.applied).toBe(true);
    expect(readFileSync(path.join(dir, "config.json"), "utf8")).toBe('{"mode":"initial"}\n');
    expect(readFileSync(path.join(dir, "unmanaged.txt"), "utf8")).toBe("user updated this\n");
  });

  it("rejects path traversal, reserved directories, and symlinks escaping workspace root", async () => {
    const outsideDir = makeTempDir("omega-rewind-outside-");
    const outsideFile = path.join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "outside-secret-content\n");

    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, "safe.txt"), "original\n");
    execFileSync("git", ["add", "safe.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

    // Path traversal & absolute path & reserved directory rejections.
    expect(() => assertWorkspaceConfinedPath(repo, "../outside.txt")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, "sub/../../outside.txt")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, outsideFile)).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, ".git/config")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, ".omega/hooks.json")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, "bad\u0000name.txt")).toThrow(RewindWorkspaceConfinementError);

    // Symlink leaf and symlinked parent directory escaping workspace root.
    symlinkSync(outsideFile, path.join(repo, "escape-file.txt"));
    symlinkSync(outsideDir, path.join(repo, "escape-dir"));
    expect(() => assertWorkspaceConfinedPath(repo, "escape-file.txt")).toThrow(RewindWorkspaceConfinementError);
    expect(() => assertWorkspaceConfinedPath(repo, "escape-dir/secret.txt")).toThrow(RewindWorkspaceConfinementError);

    // Explicit managedPaths with escaping symlink or traversal must reject.
    const store = createRewindCheckpointStore({ workspaceRoot: repo });
    await expect(store.captureCheckpoint({ managedPaths: ["../secret.txt"] })).rejects.toThrow(RewindWorkspaceConfinementError);
    await expect(store.captureCheckpoint({ managedPaths: ["escape-file.txt"] })).rejects.toThrow(RewindWorkspaceConfinementError);

    // Clean capture, then attacker replaces tracked file with a symlink pointing outside workspace before restore.
    rmSync(path.join(repo, "escape-file.txt"));
    rmSync(path.join(repo, "escape-dir"));
    await store.captureCheckpoint({ label: "clean" });
    rmSync(path.join(repo, "safe.txt"));
    symlinkSync(outsideFile, path.join(repo, "safe.txt"));

    const result = await store.restoreRewind(1);
    expect(result.applied).toBe(false);
    expect(result.reason).toBe("confinement-error");
    // Outside file must remain completely untouched.
    expect(readFileSync(outsideFile, "utf8")).toBe("outside-secret-content\n");
  });

  it("captures pre-turn checkpoints automatically via createChatOmegaRuntime middleware before mutating tools", async () => {
    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, "target.txt"), "before-agent-edit\n");
    execFileSync("git", ["add", "target.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });

    const editTool: ToolDefinition = {
      name: "write_file",
      description: "Write content to a file in the workspace.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false
      },
      annotations: { readOnly: false },
      execute(args) {
        const record = args as { path: string; content: string };
        writeFileSync(path.join(repo, record.path), record.content);
        return { ok: true };
      }
    };

    let callCount = 0;
    const provider: ModelProvider = {
      id: "rewind-middleware-provider",
      supports: ["text"],
      async generate(_request: ModelRequest): Promise<ModelResponse> {
        callCount += 1;
        if (callCount === 1) {
          return {
            content: "Editing target.txt.",
            toolCalls: [{ id: "call-1", name: "write_file", arguments: { path: "target.txt", content: "after-agent-edit\n" } }]
          };
        }
        return { content: "Done editing." };
      }
    };
    const approveTool: ToolApprovalHandler = () => ({ approved: true });

    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [editTool],
      alwaysVisibleToolNames: [editTool.name],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env: {} },
      forgeHost: { workspaceRoot: repo }
    });

    const boundStore = rewindCheckpointStoreForApp(runtime.app);
    expect(boundStore).toBeDefined();
    expect(boundStore).toBe(runtime.rewindCheckpoints);

    const agent = chatAgent(provider.id, [editTool], undefined, { toolSurface: runtime.toolSurface });
    runtime.app.registerAgent(agent);
    await runtime.app.run(agent.spec.id, { input: "Update target.txt" });

    expect(readFileSync(path.join(repo, "target.txt"), "utf8")).toBe("after-agent-edit\n");
    expect(boundStore!.listCheckpoints().length).toBe(1);

    const restored = await boundStore!.restoreRewind(1);
    expect(restored.applied).toBe(true);
    expect(readFileSync(path.join(repo, "target.txt"), "utf8")).toBe("before-agent-edit\n");
  });

  it("keeps user edits when the agent ran a shell command or wrote a file that was untracked before the session", async () => {
    for (const call of [
      { name: "shell", arguments: { command: "make" } },
      { name: "write_file", arguments: { path: "draft.txt", content: "agent draft\n" } }
    ]) {
      const repo = initTempGitRepo();
      writeFileSync(path.join(repo, "app.txt"), "v0\n");
      execFileSync("git", ["add", "app.txt"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "v0"], { cwd: repo });
      writeFileSync(path.join(repo, "draft.txt"), "my draft\n");

      const store = createRewindCheckpointStore({ workspaceRoot: repo });
      const middleware = createRewindCheckpointMiddleware({ store, tools: [] });
      const context = { agent: { id: "chat" } } as never;
      await middleware.beforeAgent?.({ agentId: "chat" } as never);
      await middleware.beforeTool?.({ id: "call-1", ...call }, context);
      writeFileSync(path.join(repo, "app.txt"), "my edit\n");

      const restored = await store.restoreRewind(1);
      expect(restored).toMatchObject({ applied: false, reason: "no-file-changes" });
      expect(restored.diff?.notRestoredByDefault).toEqual(["app.txt"]);
      expect(readFileSync(path.join(repo, "app.txt"), "utf8")).toBe("my edit\n");
    }
  });
});

describe.each([["in a git repository", true], ["without git", false]])("a restore where a file and a folder took each other's place, %s", (_where, git) => {
  /** Three files that Omega changed, the middle one in a folder or not, and what is on disk now. */
  async function changed(middle: string) {
    const root = git ? initTempGitRepo() : makeTempDir("omega-rewind-place-");
    const at = (name: string): string => path.join(root, name);
    mkdirSync(path.dirname(at(middle)), { recursive: true });
    for (const name of ["a.txt", middle, "z.txt"]) writeFileSync(at(name), "old\n");
    if (git) {
      execFileSync("git", ["add", "-A"], { cwd: root });
      execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });
    }
    const store = createRewindCheckpointStore({ workspaceRoot: root });
    store.beginTurn();
    await store.ensureCheckpointForActiveTurn();
    for (const name of ["a.txt", middle, "z.txt"]) store.trackManagedPath(name);
    for (const name of ["a.txt", "z.txt"]) writeFileSync(at(name), "new\n");
    const ends = (): string[] => ["a.txt", "z.txt"].map((name) => readFileSync(at(name), "utf8"));
    return { at, store, ends };
  }

  it.each([{}, { includeUnscoped: true }])("changes nothing and names the folder where a file was (%o)", async (options) => {
    const { at, store, ends } = await changed("m.txt");
    rmSync(at("m.txt"));
    mkdirSync(at("m.txt"));
    writeFileSync(at("m.txt/in.txt"), "inner\n");
    expect(await store.restoreRewind(1, options)).toMatchObject({ applied: false, reason: "error", error: "m.txt is a folder now, so the file of that name cannot be put back. No file was changed. Move the folder away, then try again." });
    expect(ends()).toEqual(["new\n", "new\n"]);
    expect(readFileSync(at("m.txt/in.txt"), "utf8")).toBe("inner\n");
    expect(await store.redoLastRestore?.()).toMatchObject({ applied: false });
    renameSync(at("m.txt"), at("aside"));
    expect(await store.restoreRewind(1)).toMatchObject({ applied: true });
    expect([...ends(), readFileSync(at("m.txt"), "utf8")]).toEqual(["old\n", "old\n", "old\n"]);
  });

  it.each([["as Linux and macOS answer", false], ["as Windows answers", true]])("changes nothing and names the file where a folder was, %s", async (_system, windows) => {
    const { at, store, ends } = await changed("m/f.txt");
    rmSync(at("m"), { recursive: true });
    writeFileSync(at("m"), "a file\n");
    if (windows) {
      const real = fs.lstatSync;
      vi.spyOn(fs, "lstatSync").mockImplementation(((file: string, how?: fs.StatSyncOptions) => {
        try {
          return real(file, how);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
          if (how?.throwIfNoEntry === false) return undefined;
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
      }) as typeof fs.lstatSync);
      syncBuiltinESMExports();
    }
    expect(await store.restoreRewind(1)).toMatchObject({ applied: false, reason: "error", error: "m is a file now, so m/f.txt cannot be in it. Move that file away, then try again." });
    expect(ends()).toEqual(["new\n", "new\n"]);
    expect(readFileSync(at("m"), "utf8")).toBe("a file\n");
  });

  it("/redo changes nothing either when a folder is where it has to put a file", async () => {
    const { at, store, ends } = await changed("m.txt");
    store.trackManagedPath("made.txt");
    writeFileSync(at("made.txt"), "made\n");
    expect(await store.restoreRewind(1)).toMatchObject({ applied: true });
    mkdirSync(at("made.txt"));
    expect(await store.redoLastRestore?.()).toMatchObject({ applied: false, reason: "error", error: expect.stringContaining("made.txt is a folder now") });
    expect(ends()).toEqual(["old\n", "old\n"]);
    rmSync(at("made.txt"), { recursive: true });
    expect(await store.redoLastRestore?.()).toMatchObject({ applied: true });
    expect([...ends(), readFileSync(at("made.txt"), "utf8")]).toEqual(["new\n", "new\n", "made\n"]);
  });
});
