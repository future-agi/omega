import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DockerSandbox,
  LocalSandbox,
  SandboxProtectedPathMutationError,
  type SandboxAntiLeakPolicy,
} from "./index.js";

// A protected path is fingerprinted before and after every command: each file body outside a metadata-only
// tree is read and hashed. The calls now run concurrently; these tests hold the guard to what it did when
// they ran one at a time: the same digest, every byte still hashed, the same verdicts and the same failures.

type FsCall = "stat" | "readdir" | "readFile";
const io = vi.hoisted(() => ({
  counting: false,
  hook: undefined as ((call: "stat" | "readdir" | "readFile", target: string) => void) | undefined,
  started: 0,
  active: 0,
  maxActive: 0,
  readBytes: 0,
  maxReadBytes: 0,
  aloneViolations: 0,
  oversizedInFlight: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const OVERSIZED = 16 * 1024 * 1024;
  const watched =
    <A extends unknown[], R>(call: FsCall, original: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      if (!io.counting && io.hook === undefined) return original(...args);
      const target = String(args[0]);
      io.started += 1;
      io.active += 1;
      io.maxActive = Math.max(io.maxActive, io.active);
      const size =
        call === "readFile" ? ((await actual.stat(target).catch(() => undefined))?.size ?? 0) : 0;
      if (call === "readFile") {
        const oversized = size > OVERSIZED;
        if ((oversized && io.readBytes > 0) || (!oversized && size > 0 && io.oversizedInFlight > 0))
          io.aloneViolations += 1;
        if (oversized) io.oversizedInFlight += 1;
        io.readBytes += size;
        io.maxReadBytes = Math.max(io.maxReadBytes, io.readBytes);
      }
      try {
        io.hook?.(call, target);
        return await original(...args);
      } finally {
        io.active -= 1;
        if (call === "readFile") {
          io.readBytes -= size;
          if (size > OVERSIZED) io.oversizedInFlight -= 1;
        }
      }
    };
  const stat = watched("stat", actual.stat as (...args: unknown[]) => Promise<unknown>);
  const readdir = watched("readdir", actual.readdir as (...args: unknown[]) => Promise<unknown>);
  const readFile = watched("readFile", actual.readFile as (...args: unknown[]) => Promise<unknown>);
  return { ...actual, stat, readdir, readFile, default: { ...actual, stat, readdir, readFile } };
});

const created: string[] = [];
afterEach(async () => {
  io.counting = false;
  io.hook = undefined;
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});
function resetCounts(): void {
  Object.assign(io, {
    started: 0,
    active: 0,
    maxActive: 0,
    readBytes: 0,
    maxReadBytes: 0,
    aloneViolations: 0,
    oversizedInFlight: 0,
  });
}

async function temporary(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  created.push(directory);
  return directory;
}
async function put(root: string, relative: string, body: string | Buffer): Promise<string> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
  return target;
}

/** A workspace with a `.git` that has what a clone has outside its objects: index, config, refs, logs, hooks, a worktree. */
async function repository(): Promise<string> {
  const root = await temporary("omega-antileak-fingerprint-");
  await put(root, ".git/HEAD", "ref: refs/heads/main\n");
  await put(root, ".git/config", "[core]\n\tbare = false\n");
  await put(root, ".git/index", `DIRC${"i".repeat(8192)}`);
  await put(root, ".git/packed-refs", "# pack-refs with: peeled fully-peeled sorted\n");
  await put(root, ".git/refs/heads/main", `${"a".repeat(40)}\n`);
  await put(root, ".git/refs/heads/x", `${"b".repeat(40)}\n`);
  await mkdir(path.join(root, ".git", "refs", "tags"), { recursive: true });
  await put(root, ".git/hooks/pre-commit", "#!/bin/sh\nexit 0\n");
  await put(root, ".git/logs/HEAD", "0000 1111 bench <b@example.invalid> 0 +0000\tcommit: one\n");
  await put(root, ".git/worktrees/side/index", `DIRC${"w".repeat(1024)}`);
  await put(root, ".git/objects/ab/cdef0123", "blob");
  await put(root, "README.md", "hello\n");
  return root;
}

/** Chat's protection of `.git`, without kernel confinement so a command's write reaches the after-the-command check. */
const chatLike = (root: string, antiLeak: SandboxAntiLeakPolicy = {}): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root,
    confineShell: "off",
    antiLeak: {
      forbiddenPaths: [".git"],
      commandMutationMetadataOnlyPaths: [".git/objects"],
      ...antiLeak,
    },
  });

type Snapshotting = {
  snapshotAntiLeakProtectedPaths(
    copyReadOnly?: boolean,
  ): Promise<readonly { readonly matched: string; readonly fingerprint: string }[]>;
};
async function fingerprintOf(sandbox: LocalSandbox, matched = ".git"): Promise<string> {
  const snapshot = await (sandbox as unknown as Snapshotting).snapshotAntiLeakProtectedPaths();
  const entry = snapshot.find((candidate) => candidate.matched === matched);
  if (entry === undefined) throw new Error(`no snapshot of ${matched}`);
  return entry.fingerprint;
}

/** The walk as it was when its calls ran one at a time: the oracle for the digest. */
async function serialFingerprint(
  resolved: string,
  metadataOnly: readonly string[],
  exempt: readonly string[],
  metadata: (resolved: string) => Promise<string>,
): Promise<string> {
  const exempted = (candidate: string) =>
    exempt.some((entry) => candidate === entry || candidate.startsWith(`${entry}${path.sep}`));
  try {
    if (exempted(resolved)) return "exempt";
    if (
      metadataOnly.some((entry) => resolved === entry || resolved.startsWith(`${entry}${path.sep}`))
    )
      return await metadata(resolved);
    const info = await stat(resolved);
    const hash = createHash("sha256");
    hash.update(info.isDirectory() ? "dir:" : info.isFile() ? "file:" : "other:");
    hash.update(String(info.mode));
    hash.update(":");
    if (info.isDirectory()) {
      const entries = (await readdir(resolved, { withFileTypes: true })).sort((left, right) =>
        left.name.localeCompare(right.name),
      );
      for (const entry of entries) {
        const child = path.join(resolved, entry.name);
        if (exempted(child)) continue;
        hash.update(entry.name);
        hash.update("\0");
        hash.update(await serialFingerprint(child, metadataOnly, exempt, metadata));
        hash.update("\0");
      }
    } else if (info.isFile()) {
      hash.update(await readFile(resolved));
    } else {
      hash.update(String(info.size));
    }
    return hash.digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

/** The serial digest of `.git` under {@link chatLike} with `antiLeak`; a metadata-only tree is fingerprinted by the sandbox itself. */
async function serialGitFingerprint(
  root: string,
  antiLeak: SandboxAntiLeakPolicy = {},
): Promise<string> {
  const policy = { commandMutationMetadataOnlyPaths: [".git/objects"], ...antiLeak };
  const metadataOnly = (policy.commandMutationMetadataOnlyPaths ?? []).map((entry) =>
    path.resolve(root, entry),
  );
  const exempt = (policy.commandMutationExemptPaths ?? []).map((entry) =>
    path.resolve(root, entry),
  );
  const metadata = (resolved: string) =>
    fingerprintOf(
      chatLike(root, { ...policy, forbiddenPaths: [path.relative(root, resolved)] }),
      path.relative(root, resolved),
    );
  return await serialFingerprint(path.resolve(root, ".git"), metadataOnly, exempt, metadata);
}

/** A Node command that changes `.git` from inside: the name is built at run time, so only the after-the-command check can see it. */
const inGit = (body: string, ...args: string[]) => ({
  command: process.execPath,
  args: [
    "-e",
    `const fs = require('fs'); const g = ['.g', 'it'].join(''); const flip = (p) => { const b = fs.readFileSync(p); b[0] ^= 1; fs.writeFileSync(p, b); }; ${body}`,
    ...args,
  ],
});

const enoent = (target: string) =>
  Object.assign(new Error(`ENOENT: no such file or directory, '${target}'`), { code: "ENOENT" });

// Links, `true`, `sh` and POSIX modes throughout; the Windows job runs its own list of files.
const POSIX = process.platform !== "win32";

describe.runIf(POSIX)("the fingerprint of a protected .git", () => {
  it("is the digest the serial walk made, with every file body hashed, links followed and exempt names left out", async () => {
    const root = await repository();
    const outside = await temporary("omega-antileak-outside-");
    await put(outside, "hooks/shared.sh", "echo shared\n");
    await put(outside, "dir/nested/file", "nested\n");
    await symlink(
      path.join(outside, "hooks", "shared.sh"),
      path.join(root, ".git", "hooks", "post-commit"),
    );
    await symlink(path.join(outside, "dir"), path.join(root, ".git", "linked-dir"));
    // Names whose locale order differs from code-unit order, an empty file, and a deep tree.
    for (const name of ["B", "a", "_x", "é", "Z1", "z0"])
      await put(root, `.git/refs/heads/feature/${name}`, `${name}\n`);
    await put(root, ".git/empty", "");
    await put(root, ".git/logs/refs/heads/feature/deep/er/still", "log\n");
    await put(root, ".git/omega.lock", "held\n");
    await put(root, ".git/state/exempt-dir/inside", "busy\n");
    const antiLeak = { commandMutationExemptPaths: [".git/omega.lock", ".git/state/exempt-dir"] };

    const concurrent = await fingerprintOf(chatLike(root, antiLeak));
    expect(concurrent).toBe(await serialGitFingerprint(root, antiLeak));
    // Exempt names are not folded: removing them leaves the digest as it was.
    await rm(path.join(root, ".git", "omega.lock"));
    await rm(path.join(root, ".git", "state", "exempt-dir"), { recursive: true });
    expect(await fingerprintOf(chatLike(root, antiLeak))).toBe(concurrent);
  });

  it("reads every file body: the bytes hashed are the bytes of every file outside .git/objects", async () => {
    const root = await repository();
    const bodies = { total: 0 };
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const target = path.join(directory, entry.name);
        if (target === path.join(root, ".git", "objects")) continue;
        if (entry.isDirectory()) await walk(target);
        else bodies.total += (await stat(target)).size;
      }
    };
    await walk(path.join(root, ".git"));
    const read: string[] = [];
    io.hook = (call, target) => {
      if (call === "readFile") read.push(target);
    };
    await fingerprintOf(chatLike(root));
    io.hook = undefined;
    let total = 0;
    for (const target of read) total += (await stat(target)).size;
    expect(total).toBe(bodies.total);
    expect(read.some((target) => target.includes(`${path.sep}objects${path.sep}`))).toBe(false);
  });

  it("switches to the metadata walk at a nested metadata-only folder: a link there is not followed", async () => {
    const root = await repository();
    const outside = await temporary("omega-antileak-outside-");
    await put(outside, "pack", "one\n");
    await symlink(outside, path.join(root, ".git", "objects", "alternates-dir"));
    const before = await fingerprintOf(chatLike(root));
    await writeFile(path.join(outside, "pack"), "two\n");
    expect(await fingerprintOf(chatLike(root))).toBe(before);
    // Without the boundary the link is followed and the body is hashed.
    const followed = await fingerprintOf(chatLike(root, { commandMutationMetadataOnlyPaths: [] }));
    await writeFile(path.join(outside, "pack"), "six\n");
    expect(await fingerprintOf(chatLike(root, { commandMutationMetadataOnlyPaths: [] }))).not.toBe(
      followed,
    );
  });

  it("folds an entry that vanished after readdir (before its stat or its read) as missing, under its name", async () => {
    const root = await repository();
    const gone = path.join(root, ".git", "refs", "heads", "x");
    const present = await fingerprintOf(chatLike(root));
    const vanished: Partial<Record<FsCall, string>> = {};
    for (const call of ["stat", "readFile"] as const) {
      io.hook = (made, target) => {
        if (made === call && target === gone) throw enoent(target);
      };
      vanished[call] = await fingerprintOf(chatLike(root));
      expect(vanished[call]).toBe(await serialGitFingerprint(root));
      io.hook = undefined;
    }
    expect(vanished.stat).toBe(vanished.readFile);
    expect(vanished.stat).not.toBe(present);
    // Its name is still folded: the digest is not the one of a tree that never had it.
    await rm(gone);
    expect(await fingerprintOf(chatLike(root))).not.toBe(vanished.stat);
  });

  it("tells a ref under heads from the same ref under tags", async () => {
    const root = await repository();
    const before = await fingerprintOf(chatLike(root));
    await rename(
      path.join(root, ".git", "refs", "heads", "x"),
      path.join(root, ".git", "refs", "tags", "x"),
    );
    const after = await fingerprintOf(chatLike(root));
    expect(after).not.toBe(before);
    expect(after).toBe(await serialGitFingerprint(root));
  });

  it("rejects once with the first other error, stops starting calls, and leaves nothing running or unhandled", async () => {
    const root = await repository();
    for (let index = 0; index < 400; index += 1)
      await put(root, `.git/refs/heads/many/f${String(index).padStart(3, "0")}`, `${index}\n`);
    resetCounts();
    io.counting = true;
    await fingerprintOf(chatLike(root));
    const full = io.started;
    expect(io.maxActive).toBeGreaterThan(1);
    expect(io.maxActive).toBeLessThanOrEqual(64);

    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      resetCounts();
      io.hook = (call, target) => {
        if (call === "readFile" && target.endsWith(`${path.sep}f005`)) throw denied;
      };
      const error = await fingerprintOf(chatLike(root)).catch((caught: unknown) => caught);
      expect(error).toBe(denied);
      expect(io.active).toBe(0);
      const startedWhenRejected = io.started;
      expect(startedWhenRejected).toBeLessThan(full / 2);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(io.started).toBe(startedWhenRejected);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("holds file bodies in flight to 16 MiB and reads a larger one alone, still hashing all of it", async () => {
    const root = await repository();
    // One folder, so its files are read together and only the budget holds them back.
    for (let index = 0; index < 5; index += 1) {
      await truncate(await put(root, `.git/lfs/objects/ab/blob${index}`, ""), 4 * 1024 * 1024);
    }
    await truncate(await put(root, ".git/lfs/objects/ab/big", ""), 17 * 1024 * 1024);
    resetCounts();
    io.counting = true;
    const concurrent = await fingerprintOf(chatLike(root));
    io.counting = false;
    expect(io.aloneViolations).toBe(0);
    expect(io.maxReadBytes).toBeLessThanOrEqual(17 * 1024 * 1024);
    expect(concurrent).toBe(await serialGitFingerprint(root));
  });

  it.each([2, 200])(
    "fails on a folder with %i links back to itself at the serial walk's ELOOP, after the same calls",
    async (links) => {
      const root = await repository();
      const loop = path.join(root, ".git", "loop");
      await mkdir(loop);
      for (let index = 0; index < links; index += 1)
        await symlink(".", path.join(loop, `l${String(index).padStart(3, "0")}`));
      // Past the cap a regression fails at once, instead of opening a folder per link at every level.
      const capped = Object.assign(new Error("too many calls"), { code: "ECAP" });
      const walked = async (fingerprint: () => Promise<string>) => {
        let calls = 0;
        resetCounts();
        io.hook = (_call, target) => {
          if (io.started > 20_000) throw capped;
          if (target.startsWith(loop)) calls += 1;
        };
        try {
          return {
            error: await fingerprint().then(
              () => undefined,
              (caught: unknown) => caught,
            ),
            calls,
          };
        } finally {
          io.hook = undefined;
        }
      };
      const serial = await walked(() => serialGitFingerprint(root));
      const concurrent = await walked(() => fingerprintOf(chatLike(root)));
      expect((serial.error as NodeJS.ErrnoException).code).toBe("ELOOP");
      expect((concurrent.error as Error).message).toBe((serial.error as Error).message);
      expect(concurrent.calls).toBe(serial.calls);
      expect(io.active).toBe(0);
    },
  );
});

describe.runIf(POSIX)("a command under chat's protection of .git", () => {
  it("runs when it changes nothing", async () => {
    const root = await repository();
    const sandbox = chatLike(root);
    await expect(sandbox.run({ command: "true" })).resolves.toMatchObject({ exitCode: 0 });
    await expect(sandbox.run(inGit("fs.readFileSync(g + '/index')"))).resolves.toMatchObject({
      exitCode: 0,
    });
  });

  it.each([".git/index", ".git/refs/heads/x", ".git/hooks/pre-commit", ".git/config"])(
    "is refused after a one-byte change to %s",
    async (relative) => {
      const root = await repository();
      const before = await readFile(path.join(root, relative));
      const failure = await chatLike(root)
        .run(inGit("flip(g + '/' + process.argv[1])", relative.slice(5)))
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
      expect((failure as SandboxProtectedPathMutationError).protectedPath).toBe(".git");
      expect((await readFile(path.join(root, relative))).length).toBe(before.length);
    },
  );

  it("is refused after a same-size change with the file's times put back", async () => {
    const root = await repository();
    const failure = await chatLike(root)
      .run(
        inGit(
          "const p = g + '/index'; const s = fs.statSync(p); flip(p); fs.utimesSync(p, s.atime, s.mtime);",
        ),
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
  });

  it("is refused after it moves a ref from heads to tags", async () => {
    const root = await repository();
    const failure = await chatLike(root)
      .run(inGit("fs.renameSync(g + '/refs/heads/x', g + '/refs/tags/x')"))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
    expect(existsSync(path.join(root, ".git", "refs", "tags", "x"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "is refused after it puts one file in place of two whose names and contents spell the same listing",
    async () => {
      const root = await repository();
      const folder = path.join(root, ".git", "hooks");
      const digestOf = async (name: string): Promise<string> => {
        const target = path.join(folder, name);
        const hash = createHash("sha256");
        hash.update(`file:${(await stat(target)).mode}:`);
        hash.update(await readFile(target));
        return hash.digest("hex");
      };
      await put(root, ".git/hooks/q", "one\n");
      await put(root, ".git/hooks/r", "two\n");
      const joined = `q:${await digestOf("q")}|r`;
      await put(root, "join.sh", `cd .git/hooks && mv r '${joined}' && rm q\n`);
      const before = await fingerprintOf(chatLike(root));
      await expect(chatLike(root).run({ command: "sh", args: ["join.sh"] })).rejects.toThrow(
        SandboxProtectedPathMutationError,
      );
      expect((await readdir(folder)).sort()).toEqual(["pre-commit", joined].sort());
      expect(await fingerprintOf(chatLike(root))).not.toBe(before);
      expect(await fingerprintOf(chatLike(root))).toBe(await serialGitFingerprint(root));
    },
  );

  it("is refused after it changes the file a link in .git points to", async () => {
    const root = await repository();
    const outside = await temporary("omega-antileak-outside-");
    const target = await put(outside, "shared-hook.sh", "echo one\n");
    await symlink(target, path.join(root, ".git", "hooks", "post-commit"));
    const failure = await chatLike(root)
      .run(inGit("flip(process.argv[1])", target))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
  });
});

describe.runIf(POSIX)("the callers outside chat", () => {
  it("puts back a plain SDK readOnlyPaths folder after a same-size change deep in it, and reports a forbidden one", async () => {
    const root = await temporary("omega-antileak-sdk-");
    const target = await put(root, "validator/checks/deep/run.sh", "exit 1\n");
    await put(root, "secrets/keys/one", "key\n");
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "off",
      antiLeak: { readOnlyPaths: ["validator"], forbiddenPaths: ["secrets"] },
    });
    // The names are built at run time, so only the after-the-command check can see the writes.
    const flip = (parts: readonly string[]) => ({
      command: process.execPath,
      args: [
        "-e",
        `const fs = require('fs'); const p = ${JSON.stringify(parts)}.join(''); const b = fs.readFileSync(p); b[1] ^= 1; fs.writeFileSync(p, b);`,
      ],
    });
    const failure = await sandbox
      .run(flip(["vali", "dator/checks/deep/run.sh"]))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
    expect((failure as SandboxProtectedPathMutationError).reverted).toBe(true);
    expect(await readFile(target, "utf8")).toBe("exit 1\n");
    const refused = await sandbox
      .run(flip(["sec", "rets/keys/one"]))
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SandboxProtectedPathMutationError);
    expect((refused as SandboxProtectedPathMutationError).protectedPath).toBe("secrets");
  });

  describe("DockerSandbox readOnlyPaths", () => {
    const original = LocalSandbox.prototype.run;
    const originalPath = process.env["PATH"];
    let dockerExecutable = "";
    beforeAll(async () => {
      const bin = await mkdtemp(path.join(tmpdir(), "omega-antileak-docker-bin-"));
      await writeFile(path.join(bin, "docker"), "#!/bin/sh\nexit 99\n");
      await chmod(path.join(bin, "docker"), 0o755);
      dockerExecutable = path.join(bin, "docker");
      process.env["PATH"] = `${bin}${path.delimiter}${originalPath ?? ""}`;
    });
    afterAll(async () => {
      LocalSandbox.prototype.run = original;
      process.env["PATH"] = originalPath;
      await rm(path.dirname(dockerExecutable), { recursive: true, force: true });
    });
    afterEach(() => {
      LocalSandbox.prototype.run = original;
    });

    /** Answers the Docker CLI for one container; `start` runs `container`, the stand-in for what the command does to the bind-mounted root. */
    function fakeDocker(container: () => Promise<void>): void {
      let exists = false;
      let id = "";
      let labels: Record<string, string> = {};
      LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
        if (command.command !== dockerExecutable) return original.call(this, command);
        const args = [...(command.args ?? [])];
        const done = (stdout = "") => ({
          exitCode: 0,
          stdout,
          stderr: "",
          timedOut: false,
          timeoutMs: 5000,
        });
        if (args[0] === "create") {
          exists = true;
          id = createHash("sha256").update(args.join(" ")).digest("hex");
          labels = {};
          for (let index = 0; index < args.length; index += 1) {
            if (args[index] !== "--label") continue;
            const [key, ...value] = (args[index + 1] ?? "").split("=");
            labels[key!] = value.join("=");
          }
          return done(`${id}\n`);
        }
        if (args[0] === "container" && args[1] === "inspect") {
          return exists
            ? done(JSON.stringify([id, labels, { Running: false, Paused: false }]))
            : { exitCode: 1, stdout: "", stderr: "Error: No such container", timedOut: false };
        }
        if (args[0] === "start") {
          await container();
          return done("ran\n");
        }
        if (args[0] === "rm") exists = false;
        return done();
      };
    }

    it("leaves a run that changes nothing alone, and puts back a same-size change, checking it again after", async () => {
      const root = await temporary("omega-antileak-docker-");
      const target = await put(root, "tests/deep/check.sh", "test -f answer.txt\n");
      const sandbox = new DockerSandbox({
        mode: "docker",
        image: "alpine:3.19",
        root,
        antiLeak: { readOnlyPaths: ["tests"] },
      });
      fakeDocker(async () => undefined);
      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] })).resolves.toMatchObject({
        exitCode: 0,
      });
      fakeDocker(async () => {
        const body = await readFile(target);
        body[0] = body[0]! ^ 1;
        await writeFile(target, body);
      });
      const failure = await sandbox
        .run({ command: "sh", args: ["-c", "true"] })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SandboxProtectedPathMutationError);
      expect((failure as SandboxProtectedPathMutationError).reverted).toBe(true);
      expect(await readFile(target, "utf8")).toBe("test -f answer.txt\n");
    });
  });
});
