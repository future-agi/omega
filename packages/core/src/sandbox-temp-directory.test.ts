import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  SANDBOX_TEMP_DIRECTORY_PREFIX,
  SANDBOX_TEMP_LITERAL_PATHS_WARNING,
  SANDBOX_TEMP_NOT_A_BOUNDARY_WARNING,
  SANDBOX_TEMP_RUNTIME_DIRECTORY_WARNING,
  SANDBOX_TEMP_SHARED_WARNING,
  SandboxTempDirectory,
  createSandbox,
  releaseSandboxTempDirectories,
  type LocalSandboxPolicy,
  type SandboxCommandResult,
  type SandboxRunCommand
} from "./index.js";

// Sandboxes running at the same time on one machine shared the host's temp directory, so two commands
// that put a file there under one name read and replaced one file. tempDirectory: "private", the
// default, points each sandbox's TMPDIR, TMP and TEMP at a directory of its own; "shared" (the opt-out)
// keeps the host's variables. The commands here are Node scripts, so they run wherever Node does.
//
// Every scratch directory here is made under one root of this file's own in the repository's
// .omega/tmp (git ignores it; the package's Docker tests keep their scratch there too), not in the OS
// temp directory, and each test points the host's TMPDIR at one of them. On macOS and Linux, where
// os.tmpdir() reads TMPDIR, the private directories are made in it, and so is anything a command writes
// to $TMPDIR without one (on a tree without the option, or where Linux withholds it), so these tests
// create nothing in the developer's temp directory. On Linux the private sandboxes also get an
// XDG_RUNTIME_DIR in their policy env: the minimal env never carries the host's, and a user with no
// /run/user/<uid> (a container, CI, cron) would otherwise have the directory withheld. That rule is
// tested on its own, below and in sandbox-temp-directory-runtime-dir.test.ts.

const POSIX = process.platform !== "win32";
const SCRATCH_BASE = fileURLToPath(new URL("../../../.omega/tmp/", import.meta.url));
let fileRoot = "";
const created: string[] = [];
const sandboxes: LocalSandbox[] = [];
const savedEnv = new Map<string, string | undefined>();
let linuxRuntimeEnv: Record<string, string> = {};

beforeAll(async () => {
  await mkdir(SCRATCH_BASE, { recursive: true });
  fileRoot = await mkdtemp(path.join(SCRATCH_BASE, "omega-temp-test-"));
});

afterAll(async () => {
  if (fileRoot !== "") await removeTree(fileRoot);
});

beforeEach(async () => {
  setHostEnv("TMPDIR", await scratch("host-temp"));
  linuxRuntimeEnv = process.platform === "linux" ? { XDG_RUNTIME_DIR: await scratch("runtime") } : {};
});

afterEach(async () => {
  // The host variables first, so a failing dispose cannot leave TMPDIR pointing at a test directory.
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  try {
    for (const sandbox of sandboxes.splice(0)) await sandbox.dispose();
  } finally {
    for (const directory of created.splice(0)) await removeTree(directory);
  }
});

async function scratch(label: string): Promise<string> {
  const directory = await mkdtemp(path.join(fileRoot, `${label}-`));
  created.push(directory);
  return directory;
}

/** `rm -rf`, then again after making every directory writable: a test may leave a read-only tree. */
async function removeTree(directory: string): Promise<void> {
  try {
    await rm(directory, { recursive: true, force: true });
  } catch {
    await makeDirectoriesWritable(directory);
    await rm(directory, { recursive: true, force: true });
  }
}

async function makeDirectoriesWritable(directory: string): Promise<void> {
  try {
    if (!(await lstat(directory)).isDirectory()) return;
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await makeDirectoriesWritable(path.join(directory, entry.name));
    }
  } catch {
    // Gone already: the second rm reports anything that is left.
  }
}

function track(sandbox: LocalSandbox): LocalSandbox {
  sandboxes.push(sandbox);
  return sandbox;
}

/** The policy env with, on Linux, the XDG_RUNTIME_DIR the private sandboxes here get. */
function withRuntimeEnv(env: Record<string, string> = {}): { readonly env?: Record<string, string> } {
  const merged = { ...linuxRuntimeEnv, ...env };
  return Object.keys(merged).length > 0 ? { env: merged } : {};
}

/** A tracked sandbox with a private temp directory, named explicitly (it is also the default; see below). */
function privateSandbox(root: string, policy: Omit<LocalSandboxPolicy, "mode" | "root" | "tempDirectory"> = {}): LocalSandbox {
  return track(new LocalSandbox({ ...policy, ...withRuntimeEnv(policy.env), mode: "local", root, tempDirectory: "private" }));
}

function setHostEnv(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

/** A Node script with `fs`, `path` and `T` (the command's TMPDIR) in scope. */
function node(script: string, ...args: string[]): SandboxRunCommand {
  return {
    command: process.execPath,
    args: ["-e", `const fs = require("fs"); const path = require("path"); const T = process.env.TMPDIR; ${script}`, ...args]
  };
}

const writeTemp = (name: string, content: string): SandboxRunCommand =>
  node("fs.writeFileSync(path.join(T, process.argv[1]), process.argv[2]);", name, content);
const readTemp = (name: string): SandboxRunCommand =>
  node("process.stdout.write(fs.readFileSync(path.join(T, process.argv[1]), 'utf8'));", name);
const printTemp = (): SandboxRunCommand =>
  node("process.stdout.write(JSON.stringify({ TMPDIR: T ?? null, TMP: process.env.TMP ?? null, TEMP: process.env.TEMP ?? null, tmpdir: require('os').tmpdir() }));");

async function ok(pending: Promise<SandboxCommandResult>): Promise<SandboxCommandResult> {
  const result = await pending;
  expect(result.exitCode, result.stderr).toBe(0);
  return result;
}

async function seenTemp(sandbox: LocalSandbox, command: SandboxRunCommand = printTemp()): Promise<{
  readonly TMPDIR: string | null;
  readonly TMP: string | null;
  readonly TEMP: string | null;
  readonly tmpdir: string;
}> {
  return JSON.parse((await ok(sandbox.run(command))).stdout) as never;
}

describe("LocalSandbox private temp directory", () => {
  it("gives two sandboxes in one process their own file under the same temp name", async () => {
    const a = privateSandbox(await scratch("a"));
    const b = privateSandbox(await scratch("b"));
    await ok(a.run(writeTemp("collide.txt", "from-a")));
    await ok(b.run(writeTemp("collide.txt", "from-b")));
    // With a shared temp directory the second write replaced the first, and `a` read `from-b`.
    expect((await ok(a.run(readTemp("collide.txt")))).stdout).toBe("from-a");
    expect((await ok(b.run(readTemp("collide.txt")))).stdout).toBe("from-b");

    const directories = [a.describeTempDirectory().path, b.describeTempDirectory().path];
    expect(directories[0]).toBeDefined();
    expect(directories[0]).not.toBe(directories[1]);
    for (const directory of directories as string[]) {
      expect(path.dirname(directory)).toBe(path.resolve(tmpdir()));
      expect(path.basename(directory).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
      if (POSIX) expect(statSync(directory).mode & 0o777).toBe(0o700);
    }
  });

  it("keeps concurrent commands of two sandboxes apart, as an ensemble's members run", async () => {
    const members = [privateSandbox(await scratch("m1")), privateSandbox(await scratch("m2"))];
    // Both write, both wait long enough for the other's write to land, then both read.
    const results = await Promise.all(members.map((member, index) => ok(member.run(node(
      "fs.writeFileSync(path.join(T, 'draft.txt'), process.argv[1]); setTimeout(() => process.stdout.write(fs.readFileSync(path.join(T, 'draft.txt'), 'utf8')), 1000);",
      `member-${index + 1}`
    )))));
    expect(results.map((result) => result.stdout)).toEqual(["member-1", "member-2"]);
  });

  it("points TMPDIR, TMP and TEMP at one directory that concurrent commands of a sandbox share", async () => {
    const sandbox = privateSandbox(await scratch("vars"));
    const [first, second] = await Promise.all([seenTemp(sandbox), seenTemp(sandbox)]);
    const directory = sandbox.describeTempDirectory().path;
    expect(first).toEqual(second);
    expect(first.TMPDIR).toBe(directory);
    expect(first.TMP).toBe(directory);
    expect(first.TEMP).toBe(directory);
    if (POSIX) expect(first.tmpdir).toBe(directory);
  });

  it("deletes the directory on dispose, read-only subdirectories too, and makes a new one after", async () => {
    const sandbox = privateSandbox(await scratch("dispose"));
    await ok(sandbox.run(node(
      "fs.mkdirSync(path.join(T, 'ro', 'deep'), { recursive: true }); fs.writeFileSync(path.join(T, 'ro', 'deep', 'f.txt'), 'x');" +
        (POSIX ? " fs.chmodSync(path.join(T, 'ro', 'deep'), 0o500); fs.chmodSync(path.join(T, 'ro'), 0o500);" : "")
    )));
    const first = sandbox.describeTempDirectory().path!;
    expect(existsSync(path.join(first, "ro", "deep", "f.txt"))).toBe(true);

    await sandbox.dispose();
    expect(existsSync(first)).toBe(false);
    expect(sandbox.describeTempDirectory().path).toBeUndefined();
    expect(sandbox.describeTempDirectory().leftovers).toEqual([]);
    await sandbox.dispose();

    const again = (await seenTemp(sandbox)).TMPDIR!;
    expect(again).not.toBe(first);
    expect(existsSync(again)).toBe(true);
    await sandbox.dispose();
    expect(existsSync(again)).toBe(false);
  });

  it("creates nothing until a command needs it", async () => {
    const root = await scratch("lazy");
    const sandbox = privateSandbox(root);
    await sandbox.writeFile("notes.txt", "file tools need no temp directory");
    expect(await sandbox.readFile("notes.txt")).toBe("file tools need no temp directory");
    expect(sandbox.describeTempDirectory().path).toBeUndefined();
    await sandbox.dispose();
    expect(await readdir(root)).toEqual(["notes.txt"]);
  });

  it("gives inspectCommand and run the same directory, so the guard expands $TMPDIR as the child sees it", async () => {
    const sandbox = privateSandbox(await scratch("inspect"));
    expect(await sandbox.inspectCommand(printTemp())).toEqual({ unresolved: [] });
    const inspected = sandbox.describeTempDirectory().path;
    expect(inspected).toBeDefined();
    expect((await seenTemp(sandbox)).TMPDIR).toBe(inspected);
  });

  it("keeps a temp variable that env, secretEnv or the command's own env sets", async () => {
    const root = await scratch("explicit");
    const fixed = await scratch("fixed");
    const other = await scratch("other");
    const policyEnv = privateSandbox(root, { env: { TMPDIR: fixed } });
    const seen = await seenTemp(policyEnv);
    expect(seen.TMPDIR).toBe(fixed);
    expect(seen.TMP).toBe(policyEnv.describeTempDirectory().path);
    expect(seen.TEMP).toBe(policyEnv.describeTempDirectory().path);

    const commandEnv = await seenTemp(policyEnv, { ...printTemp(), env: { TMPDIR: other, TMP: other, TEMP: other } });
    expect([commandEnv.TMPDIR, commandEnv.TMP, commandEnv.TEMP]).toEqual([other, other, other]);

    const allThree = privateSandbox(root, { env: { TMPDIR: fixed, TMP: fixed, TEMP: fixed } });
    expect((await seenTemp(allThree)).TEMP).toBe(fixed);
    expect(allThree.describeTempDirectory().path).toBeUndefined();

    setHostEnv("TMP", other);
    const secret = privateSandbox(root, { secretEnv: ["TMP"] });
    const copied = await seenTemp(secret);
    expect(copied.TMP).toBe(other);
    expect(copied.TMPDIR).toBe(secret.describeTempDirectory().path);
  });

  it.skipIf(!POSIX)("makes the directory in the host's TMPDIR but gives the command its own, inheritEnv: true included", async () => {
    const root = await scratch("host-root");
    const hostTemp = await scratch("host");
    setHostEnv("TMPDIR", hostTemp);
    const viaCreateSandbox: LocalSandboxPolicy = { mode: "local", root, inheritEnv: true, tempDirectory: "private", ...withRuntimeEnv() };
    for (const sandbox of [
      privateSandbox(root),
      privateSandbox(root, { inheritEnv: true }),
      track(createSandbox(viaCreateSandbox) as LocalSandbox)
    ]) {
      const seen = await seenTemp(sandbox);
      expect(seen.TMPDIR).not.toBe(hostTemp);
      expect(path.dirname(seen.TMPDIR!)).toBe(hostTemp);
    }
  });

  it.skipIf(!POSIX)('passes the host\'s temp variables through with tempDirectory: "shared", as before', async () => {
    const [rootA, rootB, hostTemp] = [await scratch("sa"), await scratch("sb"), await scratch("shared")];
    setHostEnv("TMPDIR", hostTemp);
    const a = track(new LocalSandbox({ mode: "local", root: rootA, tempDirectory: "shared" }));
    const b = track(new LocalSandbox({ mode: "local", root: rootB, tempDirectory: "shared" }));
    expect((await seenTemp(a)).TMPDIR).toBe(hostTemp);
    await ok(a.run(writeTemp("collide.txt", "from-a")));
    await ok(b.run(writeTemp("collide.txt", "from-b")));
    // The collision "private" prevents.
    expect((await ok(a.run(readTemp("collide.txt")))).stdout).toBe("from-b");
    expect(a.describeTempDirectory()).toEqual({
      mode: "shared",
      variables: [],
      leftovers: [],
      warnings: [SANDBOX_TEMP_SHARED_WARNING]
    });
    expect(await readdir(hostTemp)).toEqual(["collide.txt"]);
  });

  it("states what it does not isolate", async () => {
    const report = privateSandbox(await scratch("report")).describeTempDirectory();
    expect(report).toEqual({
      mode: "private",
      parent: path.resolve(tmpdir()),
      variables: ["TMPDIR", "TMP", "TEMP"],
      leftovers: [],
      warnings: [SANDBOX_TEMP_LITERAL_PATHS_WARNING, SANDBOX_TEMP_NOT_A_BOUNDARY_WARNING]
    });
  });

  it.skipIf(!POSIX)("falls back to the host's values when the directory cannot be made, says why, and tries again", async () => {
    const root = await scratch("fallback-root");
    const parent = path.join(await scratch("fallback"), "not-yet");
    setHostEnv("TMPDIR", parent);
    const sandbox = privateSandbox(root);
    expect((await seenTemp(sandbox)).TMPDIR).toBe(parent);
    expect(sandbox.describeTempDirectory().creationError).toMatch(/ENOENT/);
    expect(sandbox.describeTempDirectory().path).toBeUndefined();

    await mkdir(parent);
    const seen = await seenTemp(sandbox);
    expect(path.dirname(seen.TMPDIR!)).toBe(parent);
    expect(sandbox.describeTempDirectory().creationError).toBeUndefined();
  });

  it("refuses an unknown tempDirectory value", async () => {
    const root = await scratch("invalid");
    expect(() => new LocalSandbox({ mode: "local", root, tempDirectory: "off" as never })).toThrow(
      'Sandbox tempDirectory must be "private" or "shared"; received "off".'
    );
  });

  it.skipIf(process.platform !== "darwin" || !existsSync(MACOS_SEATBELT_EXECUTABLE))(
    "is writable by a command under macOS shell confinement",
    async () => {
      const sandbox = privateSandbox(await scratch("confined"), { confineShell: "required" });
      expect(sandbox.describeConfinement().shell.writeConfinement).toBe("enforced");
      await ok(sandbox.run(writeTemp("confined.txt", "written")));
      expect((await ok(sandbox.run(readTemp("confined.txt")))).stdout).toBe("written");
    }
  );
});

describe("LocalSandbox temp directory by default", () => {
  // The default is "private": a sandbox built without tempDirectory gets a temp
  // directory of its own, as one built with "private" does, and dispose() deletes it. "shared" is the
  // opt-out, tested above. On Linux the policy carries an XDG_RUNTIME_DIR, as privateSandbox's does.
  it.skipIf(!POSIX)("gives each sandbox its own directory under the host's TMPDIR, and dispose deletes it", async () => {
    const [rootA, rootB, hostTemp] = [await scratch("da"), await scratch("db"), await scratch("default-host")];
    setHostEnv("TMPDIR", hostTemp);
    for (const name of ["TMP", "TEMP"]) {
      if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
      delete process.env[name];
    }
    const a = track(new LocalSandbox({ mode: "local", root: rootA, ...withRuntimeEnv() }));
    const b = track(new LocalSandbox({ mode: "local", root: rootB, inheritEnv: true, ...withRuntimeEnv() }));
    const seenA = await seenTemp(a);
    const seenB = await seenTemp(b);
    expect(seenA.TMPDIR).not.toBe(hostTemp);
    expect(path.dirname(seenA.TMPDIR!)).toBe(hostTemp);
    expect(path.basename(seenA.TMPDIR!).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect(seenA).toEqual({ TMPDIR: seenA.TMPDIR, TMP: seenA.TMPDIR, TEMP: seenA.TMPDIR, tmpdir: seenA.TMPDIR });
    expect(path.dirname(seenB.TMPDIR!)).toBe(hostTemp);
    expect(seenB.TMPDIR).not.toBe(seenA.TMPDIR);
    await ok(a.run(writeTemp("handoff.txt", "from-a")));
    await ok(b.run(writeTemp("handoff.txt", "from-b")));
    expect((await ok(a.run(readTemp("handoff.txt")))).stdout).toBe("from-a");
    expect(a.describeTempDirectory()).toEqual({
      mode: "private",
      parent: path.resolve(hostTemp),
      path: seenA.TMPDIR,
      variables: ["TMPDIR", "TMP", "TEMP"],
      leftovers: [],
      warnings: [SANDBOX_TEMP_LITERAL_PATHS_WARNING, SANDBOX_TEMP_NOT_A_BOUNDARY_WARNING]
    });

    await a.dispose();
    await b.dispose();
    expect(existsSync(seenA.TMPDIR!)).toBe(false);
    expect(existsSync(seenB.TMPDIR!)).toBe(false);
    expect(await readdir(hostTemp)).toEqual([]);
  });

  it("is what SandboxTempDirectory gives without a mode", async () => {
    const parent = await scratch("default-unit");
    const temp = new SandboxTempDirectory({ parent, platform: "darwin" });
    const env: NodeJS.ProcessEnv = { TMPDIR: "/host/tmp" };
    const directory = await temp.applyTo(env, []);
    expect(temp.mode).toBe("private");
    expect(directory).toBeDefined();
    expect(path.dirname(directory!)).toBe(path.resolve(parent));
    expect(env).toEqual({ TMPDIR: directory, TMP: directory, TEMP: directory });
    expect(await temp.acquire()).toBe(directory);
    await temp.release();
    expect(existsSync(directory!)).toBe(false);
  });
});

describe("SandboxTempDirectory on Linux without a runtime directory", () => {
  // Rootless podman, with no XDG_RUNTIME_DIR and no /run/user/<uid> of its user (containers, CI, cron,
  // `sudo -u` without a login session), keeps its runtime directory, pause process and container state
  // under TMPDIR. A private TMPDIR there can start a second pause process that outlives the sandbox and,
  // where podman was first used in the sandbox, orphan its container at dispose. So such a command keeps
  // the host's temp variables. The seams stand in for Linux and /run/user here;
  // sandbox-temp-directory-runtime-dir.test.ts tests the real /run/user/<uid> lookup.
  async function linuxTemp(usable: boolean): Promise<{ readonly temp: SandboxTempDirectory; readonly parent: string }> {
    const parent = await scratch("linux");
    return { temp: new SandboxTempDirectory({ mode: "private", parent, platform: "linux", userRuntimeDirectoryUsable: () => usable }), parent };
  }

  it("keeps the host's temp variables, makes no directory, and says why", async () => {
    const { temp, parent } = await linuxTemp(false);
    for (const runtimeDirectory of [undefined, ""]) {
      const env: NodeJS.ProcessEnv = { TMPDIR: "/host/tmp", ...(runtimeDirectory !== undefined ? { XDG_RUNTIME_DIR: runtimeDirectory } : {}) };
      await temp.applyTo(env, []);
      expect(env.TMPDIR).toBe("/host/tmp");
      expect(env.TMP).toBeUndefined();
    }
    expect(temp.describe().withheld).toBe(SANDBOX_TEMP_RUNTIME_DIRECTORY_WARNING);
    expect(temp.describe().path).toBeUndefined();
    expect(await readdir(parent)).toEqual([]);
  });

  it("gives the private directory to a command that has an XDG_RUNTIME_DIR, and clears the reason", async () => {
    const { temp } = await linuxTemp(false);
    await temp.applyTo({}, []);
    expect(temp.describe().withheld).toBeDefined();
    const env: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR: "/srv/runtime" };
    await temp.applyTo(env, []);
    const directory = temp.describe().path;
    expect(directory).toBeDefined();
    expect([env.TMPDIR, env.TMP, env.TEMP]).toEqual([directory, directory, directory]);
    expect(temp.describe().withheld).toBeUndefined();
    await temp.release();
    expect(existsSync(directory!)).toBe(false);
  });

  it("gives the private directory when the user has a runtime directory", async () => {
    const { temp } = await linuxTemp(true);
    const env: NodeJS.ProcessEnv = {};
    await temp.applyTo(env, []);
    expect(env.TMPDIR).toBe(temp.describe().path);
    expect(temp.describe().withheld).toBeUndefined();
    await temp.release();
  });

  it.each(["darwin", "win32"] as const)("does not withhold on %s", async (platform) => {
    const parent = await scratch(`non-linux-${platform}`);
    const temp = new SandboxTempDirectory({ mode: "private", parent, platform, userRuntimeDirectoryUsable: () => false });
    const env: NodeJS.ProcessEnv = {};
    await temp.applyTo(env, []);
    const directory = temp.describe().path;
    expect(directory).toBeDefined();
    expect(path.basename(directory!).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect([env.TMPDIR, env.TMP, env.TEMP]).toEqual([directory, directory, directory]);
    expect(temp.describe().withheld).toBeUndefined();
    await temp.release();
  });
});

describe("LocalSandbox private temp directory at process exit", () => {
  // A sandbox built for one command, or one per chat turn, is often never disposed. The process deletes
  // what such sandboxes still hold when it exits, so their directories and files do not pile up.
  const sandboxModule = fileURLToPath(new URL("./sandbox.ts", import.meta.url));

  /**
   * Runs a process that builds a private sandbox, runs one command and never disposes it. Its TMPDIR is
   * `hostTemp`, a scratch directory, so its private directory, and anything a command writes to $TMPDIR
   * without one, lands there. On Linux its sandbox gets an XDG_RUNTIME_DIR, as the in-process ones do.
   */
  function childRun(root: string, hostTemp: string, runtime: string, ending: string): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
    const script = `
      const { LocalSandbox } = await import(${JSON.stringify(sandboxModule)});
      const env = process.platform === "linux" ? { env: { XDG_RUNTIME_DIR: process.argv[2] } } : {};
      const sandbox = new LocalSandbox({ mode: "local", root: process.argv[1], tempDirectory: "private", ...env });
      const result = await sandbox.run({
        command: process.execPath,
        args: ["-e", "const p = require('path').join(process.env.TMPDIR, 'left.txt'); require('fs').writeFileSync(p, 'x'); process.stdout.write(p)"]
      });
      if (result.exitCode !== 0) throw new Error(result.stderr);
      process.stdout.write(result.stdout);
      ${ending}`;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, root, runtime], {
        cwd: path.dirname(sandboxModule),
        env: { ...process.env, TMPDIR: hostTemp },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  it("is deleted for every sandbox by releaseSandboxTempDirectories, including read-only subdirectories", async () => {
    // What a host calls where its process ends without an `exit` event, and what the shared test setup
    // calls after each test file (the runner ends its workers without one).
    const a = privateSandbox(await scratch("release-a"));
    const b = privateSandbox(await scratch("release-b"));
    const readOnly = privateSandbox(await scratch("release-read-only"));
    await ok(a.run(writeTemp("draft.txt", "a")));
    await ok(b.run(writeTemp("draft.txt", "b")));
    await ok(readOnly.run(node(
      "fs.mkdirSync(path.join(T, 'cache', 'pkg'), { recursive: true }); fs.writeFileSync(path.join(T, 'cache', 'pkg', 'f.txt'), 'x');" +
        (POSIX ? " fs.chmodSync(path.join(T, 'cache', 'pkg'), 0o500); fs.chmodSync(path.join(T, 'cache'), 0o500);" : "")
    )));
    const before = [a.describeTempDirectory().path!, b.describeTempDirectory().path!, readOnly.describeTempDirectory().path!];
    expect(before.every((directory) => existsSync(directory))).toBe(true);

    expect(releaseSandboxTempDirectories()).toEqual([]);
    expect(before.some((directory) => existsSync(directory))).toBe(false);
    expect(a.describeTempDirectory().path).toBeUndefined();

    const again = (await seenTemp(a)).TMPDIR!;
    expect(again).not.toBe(before[0]);
    expect(existsSync(again)).toBe(true);
    await ok(a.run(writeTemp("draft.txt", "a2")));
    expect((await ok(a.run(readTemp("draft.txt")))).stdout).toBe("a2");
  });

  it.each([
    ["ends on its own", "", 0],
    ["calls process.exit", "process.exit(3);", 3]
  ] as const)("is deleted when a process that never disposed its sandbox %s", async (_, ending, expectedCode) => {
    const hostTemp = await scratch("exit-host");
    const result = await childRun(await scratch("exit"), hostTemp, await scratch("exit-runtime"), ending);
    expect(result.code, result.stderr).toBe(expectedCode);
    const file = result.stdout;
    const directory = path.dirname(file);
    expect(path.dirname(directory)).toBe(hostTemp);
    expect(path.basename(directory).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect(path.basename(file)).toBe("left.txt");
    expect(existsSync(directory)).toBe(false);
  }, 60_000);

  // POSIX only, like the chmod in the release test: on Windows chmod only toggles a read-only
  // attribute, and the exit path there does not retry.
  it.skipIf(!POSIX)("deletes read-only subdirectories when a process exits without disposing its sandbox", async () => {
    const hostTemp = await scratch("exit-read-only-host");
    const result = await childRun(
      await scratch("exit-read-only"),
      hostTemp,
      await scratch("exit-read-only-runtime"),
      "const fs = await import('node:fs'); const path = await import('node:path'); const cache = path.join(path.dirname(result.stdout), 'cache', 'pkg'); fs.mkdirSync(cache, { recursive: true }); fs.writeFileSync(path.join(cache, 'f.txt'), 'x'); fs.chmodSync(cache, 0o500); fs.chmodSync(path.dirname(cache), 0o500);"
    );
    expect(result.code, result.stderr).toBe(0);
    const file = result.stdout;
    const directory = path.dirname(file);
    expect(path.dirname(directory)).toBe(hostTemp);
    expect(path.basename(directory).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect(existsSync(directory)).toBe(false);
  }, 60_000);
});

describe("SandboxTempDirectory on Windows variable names", () => {
  it("replaces a differently-cased variable instead of adding a second one, and matches explicit names the same way", async () => {
    const temp = new SandboxTempDirectory({ mode: "private", parent: await scratch("win"), platform: "win32" });
    const env: NodeJS.ProcessEnv = { Tmp: "C:\\old", temp: "C:\\old", Path: "C:\\bin" };
    await temp.applyTo(env, []);
    const directory = temp.describe().path;
    expect(Object.keys(env).sort()).toEqual(["Path", "TEMP", "TMP", "TMPDIR"]);
    expect([env.TMPDIR, env.TMP, env.TEMP]).toEqual([directory, directory, directory]);

    const mine: NodeJS.ProcessEnv = { TMP: "C:\\mine" };
    await temp.applyTo(mine, ["tmp"]);
    expect(mine.TMP).toBe("C:\\mine");
    await temp.release();
    expect(existsSync(directory!)).toBe(false);
  });
});
