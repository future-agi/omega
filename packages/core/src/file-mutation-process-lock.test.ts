/**
 * Two processes that change one file: two chats open in one folder. Each child is a real process that edits its own line
 * with the real edit_file tool, as fast as it can.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileMutationKey, withSandboxFileLock } from "./file-mutation-queue.js";
import { LocalSandbox } from "./sandbox.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const roots: string[] = [];
const holders: ChildProcess[] = [];
const locks: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const holder of holders.splice(0)) holder.kill("SIGKILL");
  await Promise.all(locks.splice(0).map((lock) => rm(lock, { force: true })));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-process-lock-")));
  roots.push(root);
  return root;
}

const ROUNDS = 60;
const CHILD = `
const [name, root] = process.argv.slice(1);
const { createBaselineBashTools } = await import(${JSON.stringify(pathToFileURL(path.join(SRC, "baseline-bash-tools.ts")).href)});
const { LocalSandbox } = await import(${JSON.stringify(pathToFileURL(path.join(SRC, "sandbox.ts")).href)});
const edit = createBaselineBashTools().find((tool) => tool.name === "edit_file");
const sandbox = new LocalSandbox({ root });
process.stdout.write("ready\\n");
await new Promise((resolve) => process.stdin.once("data", resolve));
for (let i = 0; i < ${ROUNDS}; i += 1) {
  const result = await edit.execute({ path: "f.txt", oldString: name + "=" + i + ";", newString: name + "=" + (i + 1) + ";" }, { sandbox });
  if (result.ok !== true) { process.stdout.write(JSON.stringify(result) + "\\n"); process.exit(1); }
}
process.exit(0);
`;

/** Takes the lock of one file and never lets go. */
const HOLDER = `
const { withSandboxFileLock } = await import(${JSON.stringify(pathToFileURL(path.join(SRC, "file-mutation-queue.ts")).href)});
const { LocalSandbox } = await import(${JSON.stringify(pathToFileURL(path.join(SRC, "sandbox.ts")).href)});
await withSandboxFileLock(new LocalSandbox({ root: process.argv[1] }), process.argv[2], async () => {
  process.stdout.write("held\\n");
  await new Promise((resolve) => setTimeout(resolve, 600_000));
});
`;

/** The lock file of `file`; it goes after the test. */
function lockOf(root: string, file: string): string {
  const name = createHash("sha256")
    .update(`real:${path.join(root, file)}`)
    .digest("hex");
  const lock = `/tmp/omega-edit-locks-${process.getuid!()}/${name}.lock`;
  locks.push(lock);
  return lock;
}

/** Another process that is changing `file` now and stays at it. */
async function startHolder(root: string, file: string): Promise<ChildProcess> {
  const holder = spawn(
    process.execPath,
    ["--import", TSX, "--input-type=module", "-e", HOLDER, root, file],
    { cwd: SRC, stdio: ["ignore", "pipe", "inherit"] },
  );
  holders.push(holder);
  lockOf(root, file);
  await new Promise((resolve) => holder.stdout!.once("data", resolve));
  return holder;
}

describe("file changes from two processes", () => {
  it.skipIf(process.platform === "win32")(
    "no edit is lost when two processes edit one file at the same time",
    async () => {
      const root = await fixture();
      await writeFile(path.join(root, "f.txt"), "a=0;\nb=0;\n");
      const children = ["a", "b"].map((name) => {
        const child = spawn(
          process.execPath,
          ["--import", TSX, "--input-type=module", "-e", CHILD, name, root],
          { cwd: SRC, stdio: ["pipe", "pipe", "pipe"] },
        );
        let output = "";
        child.stderr.on("data", (chunk) => {
          output += String(chunk);
        });
        const ready = new Promise<void>((resolve) =>
          child.stdout.on("data", (chunk) => {
            output += String(chunk);
            resolve();
          }),
        );
        const exit = new Promise<{ code: number | null; output: string }>((resolve) =>
          child.once("close", (code) => resolve({ code, output })),
        );
        return { child, ready: Promise.race([ready, exit]), exit };
      });
      await Promise.all(children.map(({ ready }) => ready));
      for (const { child } of children) child.stdin.write("go\n");
      expect(await Promise.all(children.map(({ exit }) => exit))).toEqual([
        { code: 0, output: "ready\n" },
        { code: 0, output: "ready\n" },
      ]);
      expect(await readFile(path.join(root, "f.txt"), "utf8")).toBe(`a=${ROUNDS};\nb=${ROUNDS};\n`);
    },
    120_000,
  );

  it.skipIf(process.platform === "win32").each([
    ["a file", "f.txt"],
    ["a new file in a new folder", "new-folder/sub/f.txt"],
  ])(
    "an edit of %s waits, and goes on at once when the process that held the lock was killed",
    async (_what, file) => {
      const root = await fixture();
      const holder = await startHolder(root, file);
      const sandbox = new LocalSandbox({ root });
      let done = false;
      const edit = withSandboxFileLock(sandbox, file, async () => {
        done = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(done).toBe(false);
      const killedAt = Date.now();
      holder.kill("SIGKILL");
      await edit;
      expect(Date.now() - killedAt).toBeLessThan(5_000);
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "an edit never takes the lock of a running process, however slow that one is",
    async () => {
      const root = await fixture();
      await startHolder(root, "f.txt");
      const old = new Date(Date.now() - 5 * 60_000);
      await utimes(lockOf(root, "f.txt"), old, old);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const started = Date.now();
      let ran = false;
      let failure: unknown;
      const edit = withSandboxFileLock(new LocalSandbox({ root }), "f.txt", async () => {
        ran = true;
      }).catch((error: unknown) => {
        failure = error;
      });
      while (!ran && failure === undefined) {
        await vi.advanceTimersByTimeAsync(100);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await edit;
      expect(ran).toBe(false);
      expect(String(failure)).toContain("Nothing was written");
      expect(Date.now() - started).toBeGreaterThanOrEqual(40_000);
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "a stopped edit stops waiting for the other process and is never written",
    async () => {
      const root = await fixture();
      await startHolder(root, "f.txt");
      const stop = new AbortController();
      let ran = false;
      const edit = withSandboxFileLock(
        new LocalSandbox({ root }),
        "f.txt",
        async () => {
          ran = true;
        },
        stop.signal,
      );
      setTimeout(() => stop.abort(new Error("stopped by the person")), 100);
      await expect(edit).rejects.toThrow("stopped by the person");
      expect(ran).toBe(false);
    },
    60_000,
  );

  it("a new file has the same key before and after it is made", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ root });
    const before = await fileMutationKey(sandbox, "new.txt");
    expect(before).toBe(`real:${path.join(root, "new.txt")}`);
    await writeFile(path.join(root, "new.txt"), "x");
    expect(await fileMutationKey(sandbox, "./new.txt")).toBe(before);
  });

  it("a new file in new folders has the same key before and after they are made", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ root });
    const key = `real:${path.join(root, "a", "b", "new.txt")}`;
    expect(await fileMutationKey(sandbox, "a/b/new.txt")).toBe(key);
    await mkdir(path.join(root, "a"));
    await symlink(path.join(root, "a"), path.join(root, "link"));
    expect(await fileMutationKey(sandbox, "link/b/new.txt")).toBe(key);
    await mkdir(path.join(root, "a", "b"));
    await writeFile(path.join(root, "a", "b", "new.txt"), "x");
    expect(await fileMutationKey(sandbox, path.join(root, "a", "b", "new.txt"))).toBe(key);
  });
});
