// Updates on a disk that fails the way a full disk or a container image does. The files are real, in a temp folder; only
// the one call each test names is made to fail.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { autoUpdateLockPath, withAutoUpdateLock } from "./auto-update.js";
import { writeNpmInstall } from "./npm-install.test-helper.js";
import { npmPackageDir } from "./ready-copy.js";
import {
  runPackageManagerUpdate,
  type PackageManagerInstall,
  type PackageManagerSeams,
} from "./package-manager-update.js";
import {
  defaultProbeVersion,
  installStagedNpm,
  type StagedInstallResult,
  type StagedInstallSeams,
} from "./staged-install.js";

/** Each hook runs before the real call and may throw in its place; onRead runs after it. */
const disk = vi.hoisted(() => ({
  onRead: undefined as ((file: string) => void) | undefined,
  onWrite: undefined as ((file: string) => void) | undefined,
  onSync: undefined as ((file: string) => void) | undefined,
  onRename: undefined as ((from: string) => void) | undefined,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const read = (
    ...args: Parameters<typeof fs.readFileSync>
  ): ReturnType<typeof fs.readFileSync> => {
    try {
      return fs.readFileSync(...args);
    } finally {
      disk.onRead?.(String(args[0]));
    }
  };
  const faulty = {
    readFileSync: read as typeof fs.readFileSync,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>): void => {
      disk.onWrite?.(String(args[0]));
      fs.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>): void => {
      disk.onRename?.(String(args[0]));
      fs.renameSync(...args);
    },
  };
  return { ...fs, ...faulty, default: { ...fs, ...faulty } };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const open = async (...args: Parameters<typeof fs.open>): ReturnType<typeof fs.open> => {
    const file = await fs.open(...args);
    const sync = file.sync.bind(file);
    file.sync = async () => {
      disk.onSync?.(String(args[0]));
      await sync();
    };
    return file;
  };
  return { ...fs, open, default: { ...fs, open } };
});

const PACKAGE = "@future-agi/omega";
const MB = 1024 * 1024;
const roots: string[] = [];
afterEach(() => {
  disk.onRead = undefined;
  disk.onWrite = undefined;
  disk.onSync = undefined;
  disk.onRename = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fail = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};

function installed(): { prefix: string; bin: string; env: NodeJS.ProcessEnv } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-disk-faults-")));
  roots.push(root);
  const prefix = path.join(root, "prefix");
  writeNpmInstall(prefix, "1.0.0");
  return {
    prefix,
    bin: path.join(prefix, "bin", "omega"),
    env: { OMEGA_HOME: path.join(root, "home"), PATH: process.env["PATH"] },
  };
}

/** Install 1.1.0 over 1.0.0, with one file in a subfolder. */
function install(
  at: ReturnType<typeof installed>,
  seams: StagedInstallSeams = {},
): Promise<StagedInstallResult> {
  return installStagedNpm({
    prefix: at.prefix,
    packageName: PACKAGE,
    env: at.env,
    runNpm: (staging) => {
      writeNpmInstall(staging, "1.1.0");
      const chunks = path.join(npmPackageDir(staging, PACKAGE), "chunks");
      mkdirSync(chunks);
      writeFileSync(path.join(chunks, "one.mjs"), "1");
      return undefined;
    },
    seams: { freeBytes: () => 100 * MB, publishedSize: async () => undefined, ...seams },
  });
}

describe("an update that is killed while the command names a ready copy", () => {
  /** 1.0.0 in npm's place, 1.1.0 ready inside it and in use: how every install looks after one automatic update. */
  async function withReadyCopy(): Promise<ReturnType<typeof installed>> {
    const at = installed();
    const ready = await installStagedNpm({
      prefix: at.prefix,
      packageName: PACKAGE,
      env: at.env,
      runNpm: (staging) => void writeNpmInstall(staging, "1.1.0"),
      place: () => "ready",
      seams: { freeBytes: () => 100 * MB, publishedSize: async () => undefined },
    });
    expect(ready).toEqual({ ok: true, version: "1.1.0", replaced: true });
    return at;
  }
  const update = (
    at: ReturnType<typeof installed>,
    options: Parameters<typeof writeNpmInstall>[2] = {},
  ): Promise<StagedInstallResult> =>
    installStagedNpm({
      prefix: at.prefix,
      packageName: PACKAGE,
      env: at.env,
      runNpm: (staging) => void writeNpmInstall(staging, "1.2.0", options),
      seams: { freeBytes: () => 100 * MB, publishedSize: async () => undefined },
    });

  it("leaves a command that starts, whichever step it was killed before", async () => {
    const at = await withReadyCopy();
    const starts: (string | undefined)[] = [];
    disk.onRename = () => starts.push(defaultProbeVersion(at.bin, at.env));
    expect(await update(at)).toEqual({ ok: true, version: "1.2.0", replaced: true });
    // The steps: the link to npm's own copy, npm's folder away, the new one in its place. Only between the two folder
    // renames is there no command, as in every update; after the last one it is whole.
    expect(starts).toEqual(["1.1.0", "1.0.0", undefined]);
    expect(defaultProbeVersion(at.bin, at.env)).toBe("1.2.0");
  });

  it("gives the ready copy back when the new version does not start from its place", async () => {
    const at = await withReadyCopy();
    const before = readlinkSync(at.bin);
    const result = await update(at, {
      versionLine: `case "$0" in ${at.prefix}/bin/*) exit 1;; esac; echo 1.2.0`,
    });
    expect(result.ok ? "" : result.reason).toContain("did not start from its place");
    expect(readlinkSync(at.bin)).toBe(before);
    expect(defaultProbeVersion(at.bin, at.env)).toBe("1.1.0");
  });
});

describe("a power cut soon after an update", () => {
  it("has every file of the new copy on the disk before the old one makes way", async () => {
    const at = installed();
    const synced: string[] = [];
    disk.onSync = (file) => {
      expect(defaultProbeVersion(at.bin, at.env)).toBe("1.0.0");
      synced.push(file.replace(/^.*\/\.omega-update-[^/]+\//u, ""));
    };
    expect(await install(at)).toEqual({ ok: true, version: "1.1.0", replaced: true });
    const inPackage = `lib/node_modules/${PACKAGE}`;
    expect(synced.sort()).toEqual(
      ["chunks/one.mjs", "omega-launch.cjs", "package.json"].map((file) => `${inPackage}/${file}`),
    );
  });

  it("keeps the old copy when a file does not reach the disk, unless the file system cannot sync at all", async () => {
    const at = installed();
    disk.onSync = () => fail("ENOSPC");
    expect(await install(at)).toMatchObject({
      ok: false,
      reason: "the new copy could not be prepared (ENOSPC)",
      oldCopyKept: true,
    });
    expect(defaultProbeVersion(at.bin, at.env)).toBe("1.0.0");
    expect(readdirSync(path.dirname(npmPackageDir(at.prefix, PACKAGE)))).toEqual(["omega"]);
    disk.onSync = () => fail("EINVAL");
    expect((await install(at)).ok).toBe(true);
  });
});

describe("an install in a container image's layer, which cannot be renamed", () => {
  const layer = (at: ReturnType<typeof installed>): string => {
    const live = npmPackageDir(at.prefix, PACKAGE);
    disk.onRename = (from) => {
      if (from === live) fail("EXDEV");
    };
    return live;
  };

  it("is copied aside instead, and the new copy takes its place", async () => {
    const at = installed();
    const live = layer(at);
    expect(await install(at)).toEqual({ ok: true, version: "1.1.0", replaced: true });
    expect(defaultProbeVersion(at.bin, at.env)).toBe("1.1.0");
    expect(readdirSync(path.dirname(live))).toEqual(["omega"]);
  });

  it("stays when there is no room for that copy, and says how much it needs", async () => {
    const at = installed();
    const live = layer(at);
    writeFileSync(path.join(live, "big"), Buffer.alloc(10 * MB, 1));
    let asked = 0;
    // Room when the update starts, 5 MB once npm has filled the new copy.
    const result = await install(at, { freeBytes: () => (asked++ === 0 ? 100 * MB : 5 * MB) });
    expect(result).toMatchObject({ ok: false, oldCopyKept: true });
    expect(result.ok ? "" : result.reason).toBe(
      `the new copy could not be put in place (it needs about 11 MB free on the disk that holds ${path.dirname(live)}, and 5 MB is free)`,
    );
    expect(defaultProbeVersion(at.bin, at.env)).toBe("1.0.0");
    expect(readdirSync(path.dirname(live))).toEqual(["omega"]);
  });
});

describe("an install in an image's layer that belongs to another account", () => {
  it("is not copied, because it could not be removed afterwards", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root may write it
    const at = installed();
    const live = npmPackageDir(at.prefix, PACKAGE);
    chmodSync(live, 0o555);
    disk.onRename = (from) => {
      if (from === live) fail("EXDEV");
    };
    let copied = false;
    const room = (): number => {
      // Asked before npm runs, and once more only on the way to the copy.
      copied = existsSync(path.join(path.dirname(live), "npm-ran"));
      return 100 * MB;
    };
    const result = await install(at, {
      freeBytes: room,
      publishedSize: async () => void writeFileSync(path.join(path.dirname(live), "npm-ran"), ""),
    });
    chmodSync(live, 0o755);
    expect(result).toMatchObject({
      ok: false,
      reason: "the new copy could not be put in place (EACCES)",
      oldCopyKept: true,
    });
    expect(copied).toBe(false);
    expect(defaultProbeVersion(at.bin, at.env)).toBe("1.0.0");
  });
});

describe("a disk too full to write the update lock", () => {
  async function update(
    at: ReturnType<typeof installed>,
    args: readonly string[],
    seams: PackageManagerSeams,
  ): Promise<{ code: number; text: string }> {
    const method: PackageManagerInstall = {
      kind: "npm-registry",
      packageName: PACKAGE,
      version: "1.0.0",
      prefix: at.prefix,
    };
    let text = "";
    const stdout = { write: (value: string) => ((text += value), true) };
    const code = await runPackageManagerUpdate({
      args,
      io: { env: at.env, stdout },
      env: at.env,
      method,
      seams: {
        fetchLatestVersion: async () => "1.1.0",
        publishedSize: async () => undefined,
        platform: "linux",
        otherInstallProcesses: () => [],
        runStep: (step) => {
          if (step.tool === "npm") writeNpmInstall(step.prefix, "1.1.0");
          return { status: 0 };
        },
        ...seams,
      },
    });
    return { code, text };
  }
  const full = (file: string): void => {
    if (path.basename(file) !== "owner.json") return;
    closeSync(openSync(file, "wx")); // the disk has room for the name, not for what is in the file
    fail("ENOSPC");
  };

  it("says how much space is needed, not that another update runs, and leaves no lock behind", async () => {
    const at = installed();
    disk.onWrite = full;
    const refused = await update(at, ["--yes"], { freeBytes: () => 0 });
    expect(refused.code).toBe(1);
    expect(refused.text).toMatch(
      /✗ not updated: it needs about \d+ MB free on the disk that holds .*, and 0 MB is free\.\n {4}omega 1\.0\.0 is still installed; nothing ran\.\n$/u,
    );
    expect(existsSync(autoUpdateLockPath(at.env))).toBe(false);
    disk.onWrite = undefined;
    expect((await update(at, ["--yes"], { freeBytes: () => 100 * MB })).text).toContain(
      "✓ updated omega 1.0.0 → 1.1.0.",
    );
  });

  it("says so in the log of a background update, where the log can still be written", async () => {
    const at = installed();
    disk.onWrite = full;
    expect(await update(at, ["--check", "--background"], { freeBytes: () => 0 })).toEqual({
      code: 0,
      text: "",
    });
    expect(readFileSync(path.join(at.env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toMatch(
      /omega did not look for an update: it needs about \d+ MB free .*, and 0 MB is free\.\n$/u,
    );
  });

  it("names the lock it cannot write when the disk of the install has room", async () => {
    const at = installed();
    disk.onWrite = full;
    const refused = await update(at, ["--yes"], { freeBytes: () => 100 * MB });
    expect(refused.text).toContain(
      `✗ not updated: omega cannot write its update lock ${autoUpdateLockPath(at.env)} (ENOSPC). Free some space there, then run \`omega update\` again.`,
    );
    expect(defaultProbeVersion(at.bin, at.env)).toBe("1.0.0");
  });

  it("says what to do when the omega home cannot be written", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root writes anywhere
    const at = installed();
    const home = at.env["OMEGA_HOME"]!;
    mkdirSync(home, { mode: 0o500 });
    const room = { freeBytes: () => 100 * MB };
    const line = `omega cannot write its update lock ${autoUpdateLockPath(at.env)} (EACCES). Make ${home} writable for your account, then run \`omega update\` again.`;
    expect((await update(at, ["--yes"], room)).text).toContain(`✗ not updated: ${line}`);
    chmodSync(home, 0o700);
    // The same for a lock that was left behind there.
    mkdirSync(autoUpdateLockPath(at.env));
    writeFileSync(
      path.join(autoUpdateLockPath(at.env), "owner.json"),
      JSON.stringify({ pid: 99999999, createdAt: 0 }),
    );
    chmodSync(home, 0o500);
    expect((await update(at, ["--yes"], room)).text).toContain(`✗ not updated: ${line}`);
    chmodSync(home, 0o700);
    expect((await update(at, ["--yes"], room)).text).toContain("✓ updated omega 1.0.0 → 1.1.0.");
  });
});

describe("two updates that find the same lock left behind", () => {
  const old = new Date(Date.now() - 30_000);
  for (const [what, owner] of [
    ["whose owner is gone", JSON.stringify({ pid: 99999999, createdAt: 0 })],
    ["that has no owner", undefined],
  ] as const)
    it(`never both run after a lock ${what}`, async () => {
      const at = installed();
      const lock = autoUpdateLockPath(at.env);
      mkdirSync(lock, { recursive: true });
      if (owner !== undefined) writeFileSync(path.join(lock, "owner.json"), owner);
      utimesSync(lock, old, old);
      const ran: string[] = [];
      let finish = (): void => undefined;
      let first: Promise<unknown> | undefined;
      // The second one has just read the lock when the first one takes it.
      disk.onRead = (file) => {
        if (path.basename(file) !== "owner.json") return;
        disk.onRead = undefined;
        first = withAutoUpdateLock(at.env, async () => {
          ran.push("first");
          await new Promise<void>((resolve) => (finish = resolve));
        });
      };
      const second = await withAutoUpdateLock(at.env, async () => ran.push("second"));
      expect([ran, second]).toEqual([["first"], { acquired: false }]);
      expect(JSON.parse(readFileSync(path.join(lock, "owner.json"), "utf8"))).toMatchObject({
        pid: process.pid,
      });
      finish();
      await first;
      expect(readdirSync(at.env["OMEGA_HOME"]!)).toEqual([]);
    });
});
