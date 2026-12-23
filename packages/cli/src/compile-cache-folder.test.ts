import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPILE_CACHE_MAX_BYTES,
  compileCacheFolder,
  hostConfinesWrites,
  makeCompileCache,
} from "./compile-cache-folder.js";

let root: string;
let home: string;
let env: { OMEGA_HOME: string };
const at = (...parts: string[]) => path.join(home, "compile-cache", ...parts);
const mode = (target: string) => statSync(target).mode & 0o777;

/** What a chat that ended leaves: Node's folder and a file in it. */
function filled(): void {
  makeCompileCache(env);
  compileCacheFolder(env, "1.2.3", true);
  mkdirSync(at("1.2.3", "node"), { mode: 0o700 });
  writeFileSync(at("1.2.3", "node", "file"), "code", { mode: 0o600 });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-compile-cache-")));
  home = path.join(root, "omega-home");
  mkdirSync(home, { mode: 0o700 });
  env = { OMEGA_HOME: home };
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("the compile cache folder", () => {
  it("is made for this user only, one folder per Omega version", () => {
    const old = process.umask(0);
    try {
      makeCompileCache(env);
      expect(compileCacheFolder(env, "1.2.3", true)).toEqual({
        state: "ready",
        folder: at("1.2.3"),
        bytes: 0,
      });
    } finally {
      process.umask(old);
    }
    expect([mode(at()), mode(at("1.2.3"))]).toEqual([0o700, 0o700]);
  });

  it("a start makes nothing until a chat has made the cache, and a chat makes nothing before Omega's home exists", () => {
    expect(compileCacheFolder(env, "1.2.3", true)).toEqual({ state: "none" });
    expect(readdirSync(home)).toEqual([]);
    makeCompileCache(env);
    expect(compileCacheFolder(env, "1.2.3")).toEqual({ state: "none" });
    expect(readdirSync(at())).toEqual([]);
    rmSync(home, { recursive: true });
    makeCompileCache(env);
    expect(compileCacheFolder(env, "1.2.3", true)).toEqual({ state: "none" });
    expect(existsSync(home)).toBe(false);
  });

  it("removes other versions' folders when it makes a new one, and leaves what a link in there points at", () => {
    filled();
    mkdirSync(path.join(root, "elsewhere"));
    writeFileSync(path.join(root, "elsewhere", "kept"), "");
    symlinkSync(path.join(root, "elsewhere"), at("link"));
    compileCacheFolder(env, "1.2.4", true);
    expect(readdirSync(at())).toEqual(["1.2.4"]);
    expect(existsSync(path.join(root, "elsewhere", "kept"))).toBe(true);
  });

  it("is emptied when it is too big", () => {
    filled();
    expect(compileCacheFolder(env, "1.2.3", true)).toMatchObject({ state: "ready", bytes: 4 });
    truncateSync(at("1.2.3", "node", "file"), COMPILE_CACHE_MAX_BYTES + 1);
    expect(compileCacheFolder(env, "1.2.3", true)).toMatchObject({ state: "ready", bytes: 0 });
    expect(readdirSync(at("1.2.3"))).toEqual([]);
  });

  /** Moves a part away and puts a link to it in its place. */
  const link = (target: string) => {
    renameSync(target, `${root}/moved`);
    symlinkSync(`${root}/moved`, target);
  };
  it.each<[string, () => void, string]>([
    ["Omega's home is a link", () => link(home), "a part of its path is a link"],
    ["the cache is a link", () => link(at()), "it is a link"],
    ["the version's folder is a link", () => link(at("1.2.3")), "it is a link"],
    ["Node's folder is a link", () => link(at("1.2.3", "node")), "it is a link"],
    ["a file is a link", () => link(at("1.2.3", "node", "file")), "it is a link"],
    [
      "others can write Omega's home",
      () => chmodSync(home, 0o722),
      "other users can open or change it",
    ],
    [
      "others can open the cache",
      () => chmodSync(at(), 0o750),
      "other users can open or change it",
    ],
    [
      "others can open the version's folder",
      () => chmodSync(at("1.2.3"), 0o705),
      "other users can open or change it",
    ],
    [
      "others can write Node's folder",
      () => chmodSync(at("1.2.3", "node"), 0o720),
      "other users can open or change it",
    ],
    [
      "others can write a file",
      () => chmodSync(at("1.2.3", "node", "file"), 0o602),
      "other users can open or change it",
    ],
    [
      "a folder is where a file belongs",
      () => mkdirSync(at("1.2.3", "node", "sub"), { mode: 0o700 }),
      "it is not a file",
    ],
    [
      "everything belongs to someone else",
      () =>
        void vi
          .spyOn(process as { getuid: () => number }, "getuid")
          .mockReturnValue(statSync(home).uid + 1),
      "it belongs to another user",
    ],
  ])("is not used and not repaired when %s", (_name, change, reason) => {
    filled();
    change();
    const before = readdirSync(root, { recursive: true });
    expect(compileCacheFolder(env, "1.2.3", true)).toMatchObject({ state: "refused", reason });
    expect(readdirSync(root, { recursive: true })).toEqual(before);
  });

  it("is not looked for in the current folder when OMEGA_HOME is a relative path", () => {
    expect(compileCacheFolder({ OMEGA_HOME: "omega-home" }, "1.2.3", true)).toMatchObject({
      state: "refused",
      reason: "it is not a full path",
    });
  });
});

describe.skipIf(process.platform === "win32")("whether the host can confine a command", () => {
  const put = (file: string, text: string, mode = 0o644) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text, { mode });
  };
  const linux = () => {
    put("sys/kernel/security/lsm", "lockdown,capability,landlock,yama");
    put("proc/self/status", "Name:\tomega\nSeccomp:\t0\nSeccomp_filters:\t0\n");
    put("usr/bin/python3.12", "", 0o755);
    symlinkSync("python3.12", path.join(root, "usr/bin/python3"));
    put("usr/lib/python3.12/ctypes/__init__.py", "");
  };

  it("Linux with Landlock, no filter on this process and a complete Python can", () => {
    linux();
    expect(hostConfinesWrites("linux", root)).toBe(true);
    renameSync(path.join(root, "usr/lib"), path.join(root, "usr/lib64"));
    expect(hostConfinesWrites("linux", root)).toBe(true);
  });

  it.each<[string, () => void]>([
    ["a kernel without Landlock", () => put("sys/kernel/security/lsm", "capability,yama")],
    ["a kernel that does not say", () => rmSync(path.join(root, "sys"), { recursive: true })],
    ["a container that filters calls", () => put("proc/self/status", "Seccomp:\t2\n")],
    ["a system without Python", () => rmSync(path.join(root, "usr/bin/python3"))],
    [
      "a Python without ctypes",
      () => rmSync(path.join(root, "usr/lib/python3.12/ctypes"), { recursive: true }),
    ],
  ])("%s cannot", (_name, change) => {
    linux();
    change();
    expect(hostConfinesWrites("linux", root)).toBe(false);
  });

  it("macOS with its sandbox can, other systems cannot", () => {
    expect(hostConfinesWrites("darwin", root)).toBe(false);
    put("usr/bin/sandbox-exec", "", 0o755);
    linux();
    expect(hostConfinesWrites("darwin", root)).toBe(true);
    expect(hostConfinesWrites("freebsd", root)).toBe(false);
  });

  it("says yes here only if a command's sandbox does", () => {
    const { shell } = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "auto",
    }).describeConfinement();
    if (hostConfinesWrites()) expect(shell.writeConfinement).toBe("enforced");
  });
});
