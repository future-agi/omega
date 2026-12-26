// A command does not wait for the checkpoint of a whole home folder or a cloud folder, and `/rewind` never takes a file that the
// checkpoint did not get to for one that the agent made.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execGit } from "./git-exec.js";
import {
  createRewindCheckpointMiddleware,
  createRewindCheckpointStore,
} from "./rewind-checkpoints.js";

const disk = vi.hoisted(() => ({ hangs: "", home: "", readTakesMs: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  // A cloud folder that does not answer, or a question of macOS that nobody has answered yet.
  const readdir = (...args: Parameters<typeof real.readdir>) =>
    disk.hangs !== "" && String(args[0]).endsWith(disk.hangs)
      ? new Promise(() => undefined)
      : real.readdir(...args);
  const readFile = async (...args: Parameters<typeof real.readFile>) => {
    if (disk.hangs !== "" && String(args[0]).endsWith(disk.hangs))
      return new Promise(() => undefined);
    if (disk.readTakesMs > 0) await new Promise((done) => setTimeout(done, disk.readTakesMs));
    return real.readFile(...args);
  };
  return { ...real, readdir, readFile };
});
vi.mock("node:os", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:os")>();
  return { ...real, homedir: () => (disk.home === "" ? real.homedir() : disk.home) };
});
vi.mock("./git-exec.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./git-exec.js")>();
  return { ...real, execGit: vi.fn(real.execGit) };
});

const dirs: string[] = [];
afterEach(() => {
  Object.assign(disk, { hangs: "", home: "", readTakesMs: 0 });
  vi.mocked(execGit).mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setUp() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-rewind-before-")));
  dirs.push(dir);
  const at = (file: string): string => path.join(dir, file);
  mkdirSync(at("cloud"));
  writeFileSync(at("a.txt"), "one\n");
  writeFileSync(at("cloud/mine.txt"), "mine\n");
  writeFileSync(at("z.txt"), "last\n");
  await new Promise((done) => setTimeout(done, 40));
  const store = createRewindCheckpointStore({ workspaceRoot: dir });
  const middleware = createRewindCheckpointMiddleware({ store, tools: [] });
  return {
    dir,
    at,
    store,
    turn: () => middleware.beforeAgent?.({ agentId: "chat" } as never),
    call: (name: string, args: Record<string, unknown>) =>
      middleware.beforeTool?.(
        { id: "1", name, arguments: args } as never,
        { agent: { id: "chat" } } as never,
      ),
  };
}

describe("the checkpoint before a command", () => {
  it("stops at a folder that does not answer, and leaves every file alone that it did not get to", async () => {
    const w = await setUp();
    Object.assign(disk, { hangs: "cloud", home: w.dir });
    await w.turn();
    await w.call("shell", { command: "./change-everything" });
    disk.hangs = "";
    expect(w.store.listCheckpoints()).toMatchObject([{ backend: "manifest", fileCount: 1 }]);

    writeFileSync(w.at("a.txt"), "two\n");
    writeFileSync(w.at("z.txt"), "changed\n");
    const result = await w.store.restoreRewind(1, { includeUnscoped: true });
    expect(result).toMatchObject({ applied: true, diff: { modified: ["a.txt"], deleted: [] } });
    expect(readFileSync(w.at("a.txt"), "utf8")).toBe("one\n");
    // These two were there before the command. The checkpoint says that it does not know them.
    expect(readFileSync(w.at("cloud/mine.txt"), "utf8")).toBe("mine\n");
    expect(readFileSync(w.at("z.txt"), "utf8")).toBe("changed\n");
  });

  it("gives a project on a slow disk the time it needs, and a home folder only a moment", async () => {
    const w = await setUp();
    for (let count = 0; count < 40; count += 1) writeFileSync(w.at(`cloud/${count}.txt`), "mine\n");
    // 43 files, eight at a time: 0.6 seconds to read them.
    disk.readTakesMs = 100;
    await w.turn();
    await w.call("shell", { command: "./change-everything" });
    expect(w.store.listCheckpoints()).toMatchObject([{ fileCount: 43 }]);

    disk.home = w.dir;
    await w.turn();
    await w.call("shell", { command: "./change-everything" });
    expect(w.store.listCheckpoints()[1]!.fileCount).toBeLessThan(43);
  });

  it("holds the file that a call names, however short the time was, and none that a command changed before", async () => {
    const w = await setUp();
    for (const name of ["x.txt", "y.txt"]) writeFileSync(w.at(name), "mine\n");
    await new Promise((done) => setTimeout(done, 40));
    // The look stops at "cloud", so it finds none of the three files after it.
    Object.assign(disk, { hangs: "cloud", home: w.dir });
    await w.turn();
    await w.call("file_write", { path: "x.txt", content: "agent\n" });
    writeFileSync(w.at("x.txt"), "agent\n");
    await w.call("shell", { command: "./change-something" });
    writeFileSync(w.at("y.txt"), "changed\n");
    await w.call("file_write", { file_path: w.at("y.txt"), content: "agent\n" });
    writeFileSync(w.at("y.txt"), "agent\n");
    await w.call("file_edit", { path: "z.txt" });
    writeFileSync(w.at("z.txt"), "agent\n");
    disk.hangs = "";

    const result = await w.store.restoreRewind(1, { includeUnscoped: true });
    const { modified, deleted, keptNotHeld } = result.diff!;
    expect({ modified, deleted, keptNotHeld }).toEqual({
      modified: ["x.txt", "z.txt"],
      deleted: [],
      keptNotHeld: ["cloud/mine.txt", "y.txt"],
    });
    expect(["x.txt", "y.txt", "z.txt"].map((name) => readFileSync(w.at(name), "utf8"))).toEqual([
      "mine\n",
      "agent\n",
      "last\n",
    ]);
  });

  it.each([1, 5, 15, 25, 50])(
    "brings back the text of a file that the person made %s ms before the message, also when the look did not get to it",
    async (ms) => {
      const w = await setUp();
      Object.assign(disk, { hangs: "cloud", home: w.dir });
      writeFileSync(w.at("x.txt"), "mine\n");
      await new Promise((done) => setTimeout(done, ms));
      await w.turn();
      for (const text of ["agent\n", "agent again\n"]) {
        await w.call("file_write", { path: "x.txt", content: text });
        writeFileSync(w.at("x.txt"), text);
      }
      disk.hangs = "";
      const result = await w.store.restoreRewind(1);
      expect(result.diff).toMatchObject({ modified: ["x.txt"], deleted: [] });
      expect(readFileSync(w.at("x.txt"), "utf8")).toBe("mine\n");
    },
  );

  it("is not made for a line that only prints, and is made for the next one that may write", async () => {
    const w = await setUp();
    await w.turn();
    for (const command of ["printf '%s\\n' 3", "ls -la", "cat a.txt", "pwd"])
      await w.call("shell", { command });
    expect(w.store.listCheckpoints()).toHaveLength(0);
    for (const command of [
      "printf 3 > a.txt",
      "ls; ./run",
      "echo $(./run)",
      "cat a.txt | tee b.txt",
      "echo 1 && ./run",
      "printf 3\n./run",
      "echo `./run`",
      "lsof",
      "./printf",
    ]) {
      await w.turn();
      const before = w.store.listCheckpoints().length;
      await w.call("shell", { command });
      expect(w.store.listCheckpoints(), command).toHaveLength(before + 1);
    }
  });

  it("does not wait for a file whose text does not come, and names it as not held", async () => {
    const w = await setUp();
    Object.assign(disk, { hangs: "mine.txt", home: w.dir });
    await w.turn();
    await w.call("shell", { command: "./change-everything" });
    disk.hangs = "";
    writeFileSync(w.at("cloud/mine.txt"), "changed\n");
    const result = await w.store.restoreRewind(1, { includeUnscoped: true });
    expect(result.diff ?? {}).toMatchObject({
      deleted: [],
      modified: [],
      keptNotHeld: ["cloud/mine.txt"],
    });
    expect(readFileSync(w.at("cloud/mine.txt"), "utf8")).toBe("changed\n");
  });

  it("does not ask Git for every file of a home folder that is a repository, and holds the files all the same", async () => {
    const w = await setUp();
    execFileSync("git", ["init", "-q"], { cwd: w.dir });
    disk.home = w.dir;
    await w.turn();
    await w.call("shell", { command: "./change-everything" });
    expect(vi.mocked(execGit)).not.toHaveBeenCalled();
    writeFileSync(w.at("a.txt"), "two\n");
    await expect(w.store.restoreRewind(1, { includeUnscoped: true })).resolves.toMatchObject({
      applied: true,
      diff: { modified: ["a.txt"] },
    });
    expect(readFileSync(w.at("a.txt"), "utf8")).toBe("one\n");
  });

  it("is not tried again for the same question when it failed", async () => {
    const w = await setUp();
    execFileSync("git", ["init", "-q"], { cwd: w.dir });
    const { execGit: real } =
      await vi.importActual<typeof import("./git-exec.js")>("./git-exec.js");
    vi.mocked(execGit).mockImplementation(async (args, options) => {
      if (args.includes("--others")) throw new Error("git ls-files timed out");
      return real(args, options);
    });
    const lists = () =>
      vi.mocked(execGit).mock.calls.filter(([args]) => args.includes("--others")).length;
    await w.turn();
    for (let count = 0; count < 3; count += 1) await w.call("shell", { command: "./run" });
    expect(lists()).toBe(1);
    await w.turn();
    await w.call("shell", { command: "./run" });
    expect(lists()).toBe(2);
    vi.mocked(execGit).mockImplementation(real);
  });
});
