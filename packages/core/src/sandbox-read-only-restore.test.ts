import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, SandboxProtectedPathMutationError } from "./index.js";

// A read-only path that changed while a command ran is put back where no kernel rule holds it. The change can be another
// program's, and what is there can belong to another user, so the restore must never cost files that it cannot bring back.

const disk = vi.hoisted(() => ({
  /** A path that cannot be removed, as a folder of another user cannot. */
  held: undefined as string | undefined,
  /** Nothing can be written. */
  full: false,
  /** A folder of another user: its mode cannot be changed. */
  foreign: undefined as string | undefined,
  /** A file that no rename replaces so many times, as Windows does with a read-only one. */
  stuck: undefined as string | undefined,
  refusals: 0,
  refusal: "EPERM",
  /** So many reads of `silent`, or of something in it, fail, as on a network drive that does not answer. */
  silent: undefined as string | undefined,
  unanswered: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const answers = (target: unknown) => {
    if (disk.silent === undefined || disk.unanswered === 0 || !String(target).startsWith(disk.silent)) return;
    disk.unanswered -= 1;
    throw Object.assign(new Error(`EIO: i/o error, '${String(target)}'`), { code: "EIO" });
  };
  const reading = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => async (...args: A) => {
    answers(args[0]);
    return await read(...args);
  };
  return {
    ...fs,
    lstat: reading(fs.lstat as (...args: unknown[]) => Promise<unknown>),
    stat: reading(fs.stat as (...args: unknown[]) => Promise<unknown>),
    readdir: reading(fs.readdir as (...args: unknown[]) => Promise<unknown>),
    readFile: reading(fs.readFile as (...args: unknown[]) => Promise<unknown>),
    // Like the real one: it removes what it can reach, and fails at the folder it may not open.
    rm: async (...[target, options]: Parameters<typeof fs.rm>) => {
      const { held } = disk;
      const at = String(target);
      if (held === undefined || (at !== held && !held.startsWith(at + path.sep)))
        return await fs.rm(target, options);
      for (const name of at === held ? [] : await fs.readdir(at))
        if (path.join(at, name) !== held) await fs.rm(path.join(at, name), options);
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${held}'`), {
        code: "EACCES",
      });
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[1]) === disk.stuck && disk.refusals > 0) {
        disk.refusals -= 1;
        throw Object.assign(new Error(`${disk.refusal}: refused, rename`), { code: disk.refusal });
      }
      return await fs.rename(...args);
    },
    chmod: async (...args: Parameters<typeof fs.chmod>) => {
      if (String(args[0]) === disk.foreign)
        throw Object.assign(new Error("EPERM: operation not permitted, chmod"), { code: "EPERM" });
      return await fs.chmod(...args);
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      if (disk.full) throw new Error("ENOSPC: no space left on device, write");
      return await fs.writeFile(...args);
    },
  };
});

let root: string;
const at = (...names: string[]) => path.join(root, ...names);
const text = (...names: string[]) => readFileSync(at(...names), "utf8");
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-restore-")));
  mkdirSync(at("data", "mine"), { recursive: true });
  writeFileSync(at("data", "notes.txt"), "two weeks of notes\n");
  writeFileSync(at("data", "zz.txt"), "zz\n");
  writeFileSync(at("data", "mine", "table.csv"), "a,b\n");
});
afterEach(() => {
  Object.assign(disk, {
    held: undefined,
    full: false,
    foreign: undefined,
    stuck: undefined,
    refusals: 0,
    refusal: "EPERM",
    silent: undefined,
    unanswered: 0,
  });
  rmSync(root, { recursive: true, force: true });
});

/** Runs a command that waits, changes something meanwhile, and gives the error that reports the change. */
async function meanwhile(change: () => void): Promise<SandboxProtectedPathMutationError> {
  const ended = new LocalSandbox({
    mode: "local",
    root,
    confineShell: "off",
    antiLeak: { readOnlyPaths: ["data"] },
  })
    .run({
      command: "bash",
      args: ["-c", "touch started; while [ ! -e go ]; do sleep 0.05; done; echo READY"],
    })
    .catch((error: unknown) => error);
  await expect.poll(() => existsSync(at("started")), { timeout: 20_000 }).toBe(true);
  change();
  writeFileSync(at("go"), "");
  const error = await ended;
  expect(error).toBeInstanceOf(SandboxProtectedPathMutationError);
  expect(error).toMatchObject({ commandResult: { stdout: "READY\n" } });
  return error as SandboxProtectedPathMutationError;
}
/** `ln -f` */
const linkOver = (from: string, to: string) => {
  rmSync(to);
  linkSync(from, to);
};
const files = () => (readdirSync(at("data"), { recursive: true }) as string[]).sort();
const MINE = ["mine", path.join("mine", "table.csv"), "notes.txt", "zz.txt"];

describe("a folder that is put back after a command", () => {
  it.each([
    ["is there", "pg", "pg"],
    ["stands in a new folder", "new", path.join("new", "pg")],
  ])(
    "keeps the person's files when a folder that cannot be removed %s",
    async (_where, extra, held) => {
      const error = await meanwhile(() => {
        mkdirSync(at("data", held), { recursive: true });
        disk.held = at("data", held);
        writeFileSync(at("data", "notes.txt"), "changed\n");
        writeFileSync(at("data", "added.txt"), "new\n");
        if (extra !== held) writeFileSync(at("data", extra, "own.txt"), "new\n");
      });
      expect(files()).toEqual([...new Set([...MINE, extra, held])].sort());
      expect(text("data", "notes.txt")).toBe("two weeks of notes\n");
      expect(text("data", "mine", "table.csv")).toBe("a,b\n");
      const name = JSON.stringify(path.join("data", extra));
      expect(error.reverted).toBe(false);
      expect(error.message).toContain(
        `it could not be restored, not all of ${name} could be removed or written back, the rest is as before the command (EACCES: `,
      );
    },
  );

  it("keeps what is there when the copy cannot be written", async () => {
    const error = await meanwhile(() => {
      writeFileSync(at("data", "notes.txt"), "changed\n");
      disk.full = true;
    });
    expect(files()).toEqual(MINE);
    expect(text("data", "notes.txt")).toBe("changed\n");
    expect(text("data", "zz.txt")).toBe("zz\n");
    expect(error.reverted).toBe(false);
    expect(error.message).toContain("ENOSPC");
  });

  it("leaves a read-only folder of another user as it is, and is still put back", async () => {
    mkdirSync(at("data", "sys"));
    writeFileSync(at("data", "sys", "conf"), "theirs\n");
    chmodSync(at("data", "sys"), 0o555);
    disk.foreign = at("data", "sys");
    const error = await meanwhile(() => writeFileSync(at("data", "notes.txt"), "changed\n"));
    expect(error.reverted).toBe(true);
    expect(text("data", "notes.txt")).toBe("two weeks of notes\n");
    expect(statSync(at("data", "sys")).mode & 0o7777).toBe(0o555);
    chmodSync(at("data", "sys"), 0o755);
  });

  it("puts a file back that no rename replaces, as a read-only one on Windows", async () => {
    const error = await meanwhile(() => {
      writeFileSync(at("data", "notes.txt"), "changed\n");
      Object.assign(disk, { stuck: at("data", "notes.txt"), refusals: 1 });
    });
    expect(error.reverted).toBe(true);
    expect(text("data", "notes.txt")).toBe("two weeks of notes\n");
    expect(files()).toEqual(MINE);
  });

  it("keeps the copy beside the place when it cannot take it", async () => {
    const error = await meanwhile(() => {
      writeFileSync(at("data", "notes.txt"), "changed\n");
      Object.assign(disk, { stuck: at("data", "notes.txt"), refusals: 2 });
    });
    expect(error.reverted).toBe(false);
    const copy = files().find((name) => name.startsWith(".omega-restore-"));
    expect(error.message).toContain(`its copy stands beside it as ${copy}`);
    expect(text("data", copy!)).toBe("two weeks of notes\n");
  });

  it("takes away what a command put in the place of a socket", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(at("data", "app.sock"), resolve));
    try {
      const error = await meanwhile(() => {
        rmSync(at("data", "app.sock"));
        writeFileSync(at("data", "app.sock"), "a command's own text\n");
      });
      expect(error.reverted).toBe(false);
      expect(existsSync(at("data", "app.sock"))).toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("names the end of a long path, and then the reason", async () => {
    const long = "x".repeat(230);
    const error = await meanwhile(() => {
      mkdirSync(at("data", long));
      disk.held = at("data", long);
    });
    expect(error.message).toMatch(
      /it could not be restored, not all of "…x{60}" could be removed or written back, the rest is as before the command \(EACCES/u,
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is put back when the command left a folder in it that cannot be read",
    async () => {
      const error = await meanwhile(() => {
        mkdirSync(at("data", "closed", "deep"), { recursive: true });
        chmodSync(at("data", "closed"), 0);
        writeFileSync(at("data", "notes.txt"), "changed\n");
      });
      expect(error.reverted).toBe(true);
      expect(files()).toEqual(MINE);
      expect(text("data", "notes.txt")).toBe("two weeks of notes\n");
    },
  );

  it.each([2, 3, 4, 5, 6, 8, 12, 1000])("keeps every file when %i reads in a row fail", async (unanswered) => {
    const error = await meanwhile(() => Object.assign(disk, { silent: at("data"), unanswered }));
    expect(files()).toEqual(MINE);
    expect(text("data", "notes.txt")).toBe("two weeks of notes\n");
    expect(text("data", "mine", "table.csv")).toBe("a,b\n");
    if (!error.reverted) expect(error.message).toContain("EIO");
  });

  it("takes one read that fails for no change", async () => {
    Object.assign(disk, { silent: at("data"), unanswered: 0 });
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { readOnlyPaths: ["data"] } });
    const ended = sandbox.run({
      command: "bash",
      args: ["-c", "touch started; while [ ! -e go ]; do sleep 0.05; done; echo READY"],
    });
    await expect.poll(() => existsSync(at("started")), { timeout: 20_000 }).toBe(true);
    disk.unanswered = 1;
    writeFileSync(at("go"), "");
    expect(await ended).toMatchObject({ exitCode: 0, stdout: "READY\n" });
    expect(disk.unanswered).toBe(0);
  });

  it("does not touch what is as it was", async () => {
    const service = createServer();
    await new Promise<void>((ready) => service.listen(at("data", "service"), ready));
    const inode = statSync(at("data", "notes.txt")).ino;
    const error = await meanwhile(() => writeFileSync(at("data", "zz.txt"), "changed\n"));
    expect(error.reverted).toBe(true);
    expect(statSync(at("data", "notes.txt")).ino).toBe(inode);
    expect(lstatSync(at("data", "service")).isSocket()).toBe(true);
    await new Promise((closed) => service.close(closed));
  });

  it.each([
    ["took its place with the same text", () => linkOver(at("copy"), at("data", "notes.txt"))],
    ["is a second name for it", () => linkSync(at("data", "notes.txt"), at("copy2"))],
  ])(
    "does not leave a file that can be changed from outside, when another one %s",
    async (_what, link) => {
      writeFileSync(at("copy"), "two weeks of notes\n", {
        mode: statSync(at("data", "notes.txt")).mode,
      });
      const error = await meanwhile(() => {
        link();
        writeFileSync(at("data", "zz.txt"), "changed\n");
      });
      expect(error.reverted).toBe(true);
      for (const outside of ["copy", "copy2"]) writeFileSync(at(outside), "from outside\n");
      expect(text("data", "notes.txt")).toBe("two weeks of notes\n");
      expect(statSync(at("data", "notes.txt")).nlink).toBe(1);
    },
  );

  it("keeps the copy beside the place when a folder stood there and is gone", async () => {
    const error = await meanwhile(() => {
      rmSync(at("data", "notes.txt"));
      mkdirSync(at("data", "notes.txt"));
      Object.assign(disk, { stuck: at("data", "notes.txt"), refusals: 1, refusal: "EBUSY" });
    });
    expect(error.reverted).toBe(false);
    const copy = files().find((name) => name.startsWith(".omega-restore-"));
    expect(text("data", copy!)).toBe("two weeks of notes\n");
  });

  it("does not follow a link that took the place of a folder in it", async () => {
    mkdirSync(at("outside"));
    writeFileSync(at("outside", "victim.txt"), "untouched\n");
    const error = await meanwhile(() => {
      renameSync(at("data", "mine"), at("moved"));
      symlinkSync(at("outside"), at("data", "mine"));
    });
    expect(error.reverted).toBe(true);
    expect(readdirSync(at("outside"))).toEqual(["victim.txt"]);
    expect(text("data", "mine", "table.csv")).toBe("a,b\n");
  });

  it("is as before whatever took the place of what", async () => {
    symlinkSync("notes.txt", at("data", "link"));
    writeFileSync(at("data", "run.sh"), "exit 1\n", { mode: 0o755 });
    mkdirSync(at("data", "empty"), { mode: 0o755 });
    chmodSync(at("data", "mine"), 0o555);
    const error = await meanwhile(() => {
      chmodSync(at("data", "mine"), 0o700);
      renameSync(at("data", "mine", "table.csv"), at("data", "mine", "Table.csv"));
      unlinkSync(at("data", "link")); // before its target: Node 24 leaves a link to nothing where it is with rmSync
      for (const name of ["notes.txt", "empty"]) rmSync(at("data", name), { recursive: true });
      mkdirSync(at("data", "notes.txt", "deep"), { recursive: true });
      symlinkSync("zz.txt", at("data", "link"));
      writeFileSync(at("data", "empty"), "a file now\n");
      chmodSync(at("data", "run.sh"), 0o600);
      if (process.platform === "linux")
        writeFileSync(Buffer.concat([Buffer.from(at("data", "x")), Buffer.from([0xff])]), "");
    });
    expect(error.reverted).toBe(true);
    expect(files()).toEqual([...MINE, "empty", "link", "run.sh"].sort());
    expect(text("data", "notes.txt")).toBe("two weeks of notes\n");
    expect(readlinkSync(at("data", "link"))).toBe("notes.txt");
    expect(statSync(at("data", "empty")).isDirectory()).toBe(true);
    expect(statSync(at("data", "run.sh")).mode & 0o777).toBe(0o755);
    expect(statSync(at("data", "mine")).mode & 0o777).toBe(0o555);
    chmodSync(at("data", "mine"), 0o755);
  });
});
