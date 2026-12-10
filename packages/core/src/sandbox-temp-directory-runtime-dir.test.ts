import type { Stats } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// The real per-user runtime-directory lookup behind the Linux rule, which SandboxTempDirectory uses
// unless a test passes `userRuntimeDirectoryUsable`: rootless podman's own test of /run/user/<euid>,
// a directory this user owns with owner read, write and search, and always true for root. `statSync`
// of /run/user/... and the effective uid are stubbed, so every branch runs on any POSIX host. The shared
// vitest setup imports the module before this file runs, so it is loaded again after the stub. Each
// private directory's parent is made under one root of this file's own in the repository's .omega/tmp
// (git ignores it), not in the OS temp directory, so these tests create nothing in the developer's
// temp directory.

const RUN_USER = "/run/user";
let statOf: ((target: string) => Partial<Stats>) | undefined;
const statted: string[] = [];

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const statSync = (target: unknown, ...rest: unknown[]): unknown => {
    if (statOf !== undefined && String(target).startsWith(`${RUN_USER}/`)) {
      statted.push(String(target));
      return statOf(String(target));
    }
    return (actual.statSync as (...args: unknown[]) => unknown)(target, ...rest);
  };
  return { ...actual, statSync };
});

let SandboxTempDirectory: typeof import("./sandbox-temp-directory.js").SandboxTempDirectory;
let RUNTIME_DIRECTORY_WARNING: string;
const SCRATCH_BASE = fileURLToPath(new URL("../../../.omega/tmp/", import.meta.url));
let fileRoot = "";

beforeAll(async () => {
  vi.resetModules();
  const module = await import("./sandbox-temp-directory.js");
  SandboxTempDirectory = module.SandboxTempDirectory;
  RUNTIME_DIRECTORY_WARNING = module.SANDBOX_TEMP_RUNTIME_DIRECTORY_WARNING;
  await mkdir(SCRATCH_BASE, { recursive: true });
  fileRoot = await mkdtemp(path.join(SCRATCH_BASE, "omega-temp-test-runtime-dir-"));
});

afterAll(async () => {
  if (fileRoot !== "") await rm(fileRoot, { recursive: true, force: true });
});

const realGeteuid = Object.getOwnPropertyDescriptor(process, "geteuid");
const parents: string[] = [];

afterEach(async () => {
  statOf = undefined;
  statted.length = 0;
  if (realGeteuid !== undefined) Object.defineProperty(process, "geteuid", realGeteuid);
  else delete (process as { geteuid?: unknown }).geteuid;
  for (const parent of parents.splice(0)) await rm(parent, { recursive: true, force: true });
});

function setEffectiveUid(uid: number | undefined): void {
  Object.defineProperty(process, "geteuid", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: uid === undefined ? undefined : () => uid
  });
}

const directory = (uid: number, permissions: number): Partial<Stats> => ({ isDirectory: () => true, uid, mode: 0o040000 | permissions });
const regularFile = (uid: number): Partial<Stats> => ({ isDirectory: () => false, uid, mode: 0o100700 });
const missing = (): never => {
  throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${RUN_USER}/4242'`), { code: "ENOENT" });
};

/** Whether a Linux command with `env` gets the private directory; checks the report agrees. */
async function granted(env: NodeJS.ProcessEnv = {}): Promise<boolean> {
  const parent = await mkdtemp(path.join(fileRoot, "parent-"));
  parents.push(parent);
  const temp = new SandboxTempDirectory({ mode: "private", parent, platform: "linux" });
  await temp.applyTo(env, []);
  const report = temp.describe();
  await temp.release();
  expect(report.withheld).toBe(report.path === undefined ? RUNTIME_DIRECTORY_WARNING : undefined);
  expect(env.TMPDIR).toBe(report.path);
  return report.path !== undefined;
}

describe.skipIf(process.platform === "win32")("SandboxTempDirectory's lookup of /run/user/<uid>", () => {
  it("grants the directory when /run/user/<euid> is a directory this user owns with owner read, write and search", async () => {
    setEffectiveUid(4242);
    statOf = () => directory(4242, 0o700);
    expect(await granted()).toBe(true);
    expect(statted).toEqual(["/run/user/4242"]);
  });

  it("ignores permission bits beyond the owner's", async () => {
    setEffectiveUid(4242);
    statOf = () => directory(4242, 0o755);
    expect(await granted()).toBe(true);
  });

  it("withholds it when /run/user/<euid> does not exist", async () => {
    setEffectiveUid(4242);
    statOf = missing;
    expect(await granted()).toBe(false);
    expect(statted).toEqual(["/run/user/4242"]);
  });

  it("withholds it when /run/user/<euid> is not a directory", async () => {
    setEffectiveUid(4242);
    statOf = () => regularFile(4242);
    expect(await granted()).toBe(false);
  });

  it("withholds it when another user owns /run/user/<euid>", async () => {
    setEffectiveUid(4242);
    statOf = () => directory(1000, 0o700);
    expect(await granted()).toBe(false);
  });

  it.each([
    ["0500", 0o500],
    ["0600", 0o600],
    ["0300", 0o300]
  ] as const)("withholds it when the owner lacks read, write or search (mode %s)", async (_, permissions) => {
    setEffectiveUid(4242);
    statOf = () => directory(4242, permissions);
    expect(await granted()).toBe(false);
  });

  it("grants it to root without looking: root's podman keeps its state under /run", async () => {
    setEffectiveUid(0);
    statOf = () => {
      throw new Error("root's lookup must not stat /run/user");
    };
    expect(await granted()).toBe(true);
    expect(statted).toEqual([]);
  });

  it("grants it where the process has no effective uid", async () => {
    setEffectiveUid(undefined);
    statOf = missing;
    expect(await granted()).toBe(true);
    expect(statted).toEqual([]);
  });

  it("does not look when the command has an XDG_RUNTIME_DIR", async () => {
    setEffectiveUid(4242);
    statOf = missing;
    expect(await granted({ XDG_RUNTIME_DIR: "/srv/runtime" })).toBe(true);
    expect(statted).toEqual([]);
  });
});
