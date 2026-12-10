/**
 * The macOS launcher, checked on any platform: the SBPL profile text, the constant shell program (run through bash
 * here as data, without sandbox-exec), node resolution with symlink-swap refusal on real temp symlinks, and the RSS
 * watchdog against a real child with a fake sampler. sandbox-exec itself is not run: this launcher is not reachable
 * from open() (fi-sec option b).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ORCHESTRATION_DARWIN_CLOSING_DENIES,
  ORCHESTRATION_DARWIN_ENFORCEMENT,
  ORCHESTRATION_DARWIN_MACH_SERVICES,
  ORCHESTRATION_DARWIN_OTHER_ALLOWS,
  ORCHESTRATION_DARWIN_PATH_CLASSES,
  ORCHESTRATION_DARWIN_SH_SCRIPT,
  ORCHESTRATION_DARWIN_SYSTEM_READ_PATHS,
  ORCHESTRATION_SANDBOX_EXEC_PATH,
  OrchestrationDarwinLaunchError,
  darwinNodeBinaryChange,
  darwinOrchestrationLauncher,
  orchestrationSandboxProfile,
  resolveDarwinNodeBinary,
  sampleOrchestrationChildRss,
  startRssWatchdog
} from "./orchestration-script-launcher-darwin.js";

const NODE = "/usr/local/bin/node";
const LIMITS = { cpuSeconds: 60, addressSpaceBytes: 512 * 1024 * 1024, openFiles: 32, processes: 8, memoryBytes: 256 * 1024 * 1024 };

/** Top-level forms of an SBPL text, each as one string. */
function forms(profile: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < profile.length; i += 1) {
    const c = profile[i];
    if (inString) {
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "(") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (c === ")") {
      depth -= 1;
      if (depth < 0) throw new Error("unbalanced profile");
      if (depth === 0) out.push(profile.slice(start, i + 1).replace(/\s+/gu, " "));
    }
  }
  if (depth !== 0 || inString) throw new Error("unbalanced profile");
  return out;
}

describe("orchestration darwin SBPL profile", () => {
  const profile = orchestrationSandboxProfile({ nodePath: NODE, nodeLibraryPaths: ["/opt/homebrew/opt/libuv/lib/libuv.1.dylib"] });
  const top = forms(profile);
  const allows = top.filter((form) => form.startsWith("(allow "));

  it("starts with version 1 and deny default", () => {
    expect(top[0]).toBe("(version 1)");
    expect(top[1]).toBe("(deny default)");
  });

  it("denies network, file writes and process-fork after every allow", () => {
    const lastAllow = Math.max(...allows.map((form) => top.indexOf(form)));
    for (const deny of ["(deny network*)", "(deny file-write*)", "(deny process-fork)"]) {
      expect(top.indexOf(deny)).toBeGreaterThan(lastAllow);
    }
    expect(top.slice(-3)).toEqual([...ORCHESTRATION_DARWIN_CLOSING_DENIES]);
  });

  it("allows no file write, no fork, no network, no default and no regex filter", () => {
    for (const form of allows) {
      expect(form).not.toMatch(/file-write|process-fork|network|default|regex|\(allow process\*|\(allow file\*|\(allow mach\*/u);
    }
    expect(profile).not.toMatch(/\(allow\s+(file-write|process-fork|network|default)/u);
  });

  it("allows process-exec only for /bin/sh and the node path", () => {
    const exec = allows.filter((form) => form.includes("process-exec"));
    expect(exec).toEqual([`(allow process-exec (literal "/bin/sh") (literal "${NODE}"))`]);
  });

  it("allows file reads only for node, its dylibs and the listed system paths", () => {
    const reads = allows.filter((form) => form.startsWith("(allow file-read* "));
    expect(reads).toEqual([
      "(allow file-read* " +
        [
          `(literal "${NODE}")`,
          '(literal "/opt/homebrew/opt/libuv/lib/libuv.1.dylib")',
          ...ORCHESTRATION_DARWIN_SYSTEM_READ_PATHS.map((rule) => `(${rule.filter} "${rule.path}")`)
        ].join(" ") +
        " )"
    ]);
    const metadata = allows.filter((form) => form.startsWith("(allow file-read-metadata "));
    expect(metadata).toHaveLength(1);
    expect(metadata[0]).not.toMatch(/subpath/u);
    for (const dir of ["/", "/usr", "/usr/local", "/usr/local/bin", "/opt/homebrew/opt/libuv/lib", "/private/etc", "/etc", "/var"]) {
      expect(metadata[0]).toContain(`(literal "${dir}")`);
    }
    expect(ORCHESTRATION_DARWIN_SYSTEM_READ_PATHS.map((rule) => `${rule.filter} ${rule.path}`)).toEqual([
      "literal /bin/sh",
      "subpath /usr/lib",
      "subpath /System/Library/Frameworks",
      "subpath /System/Library/PrivateFrameworks",
      "subpath /System/Library/dyld",
      "subpath /System/Volumes/Preboot/Cryptexes/OS",
      "subpath /private/var/db/dyld",
      "literal /dev/null",
      "literal /dev/random",
      "literal /dev/urandom",
      "literal /private/etc/localtime",
      "subpath /private/var/db/timezone"
    ]);
  });

  it("describes the literal-only ancestor metadata rule in the sandbox reference", () => {
    const reference = readFileSync(new URL("../../../../docs/public-docs/reference/orchestration-script-sandbox.md", import.meta.url), "utf8");
    const macOS = reference.split("## The macOS profile")[1]?.split("\n## ")[0];
    const metadataRule = macOS?.split("\n").find((line) => line.startsWith("- `file-read-metadata`"));
    expect(metadataRule).toMatch(/parent directories.*literal/u);
  });

  it("lists every mach-lookup service explicitly", () => {
    const mach = allows.filter((form) => form.includes("mach-lookup"));
    expect(mach).toEqual([`(allow mach-lookup ${ORCHESTRATION_DARWIN_MACH_SERVICES.map((name) => `(global-name "${name}")`).join(" ")} )`]);
    expect([...ORCHESTRATION_DARWIN_MACH_SERVICES]).toEqual(["com.apple.logd", "com.apple.system.notification_center"]);
    expect(profile).not.toMatch(/global-name-regex|global-name-prefix/u);
  });

  it("has no allow beyond the listed ones", () => {
    const kinds = allows.map((form) => /^\(allow ([^\s)]+)/u.exec(form)?.[1]);
    expect(kinds).toEqual(["process-exec", "file-read*", "file-read-metadata", "mach-lookup", "sysctl-read", "process-info*", "signal"]);
    expect(allows.slice(-3)).toEqual([...ORCHESTRATION_DARWIN_OTHER_ALLOWS]);
  });

  it("freezes the recorded constants", () => {
    for (const value of [ORCHESTRATION_DARWIN_SYSTEM_READ_PATHS, ORCHESTRATION_DARWIN_MACH_SERVICES, ORCHESTRATION_DARWIN_PATH_CLASSES, ORCHESTRATION_DARWIN_ENFORCEMENT]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(ORCHESTRATION_DARWIN_SYSTEM_READ_PATHS.every((rule) => Object.isFrozen(rule))).toBe(true);
  });

  it("refuses paths it cannot quote", () => {
    for (const bad of ["node", '/usr/local/bin/no"de', "/usr/local/bin/no\\de", "/usr/local/bin/no\nde", "/usr/local/../bin/node", "/usr/local/bin/nöde", "/usr/bin/"]) {
      expect(() => orchestrationSandboxProfile({ nodePath: bad })).toThrow(OrchestrationDarwinLaunchError);
    }
    expect(() => orchestrationSandboxProfile({ nodePath: NODE, nodeLibraryPaths: ['/lib/") (allow default) ("'] })).toThrow(OrchestrationDarwinLaunchError);
  });
});

describe("orchestration darwin shell constant", () => {
  it("reads only positional parameters and interpolates nothing", () => {
    expect(ORCHESTRATION_DARWIN_SH_SCRIPT).toBe('ulimit -t "$1" && ulimit -n "$2" && ulimit -u "$3" && shift 3 && unset PWD OLDPWD && exec "$@"');
    expect(ORCHESTRATION_DARWIN_SH_SCRIPT).not.toMatch(/`|\$\(|\$\{|\beval\b|'/u);
    const expansions = ORCHESTRATION_DARWIN_SH_SCRIPT.match(/\$[^"]?/gu) ?? [];
    expect(new Set(expansions)).toEqual(new Set(["$1", "$2", "$3", "$@"]));
    expect(ORCHESTRATION_DARWIN_SH_SCRIPT.match(/"\$[123@]"/gu)).toHaveLength(4);
  });

  const bash = ["/bin/bash", "/usr/bin/bash"].find((candidate) => existsSync(candidate));
  it.skipIf(bash === undefined)("passes a hostile -e source to node as data through bash, with the limits applied", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-darwin-sh-"));
    try {
      const canary = path.join(dir, "canary");
      const payload = `x' "$(touch ${canary})" \`touch ${canary}\` $HOME\nline2 ; touch ${canary}`;
      const source = `process.stdout.write(JSON.stringify({ payload: ${JSON.stringify(payload)}, argv: process.argv.slice(1), env: process.env, limits: require("fs").existsSync("/proc/self/limits") ? require("fs").readFileSync("/proc/self/limits", "utf8") : "" }))`;
      const node = realpathSync(process.execPath);
      // Linux counts node's threads against RLIMIT_NPROC in the init namespace, so the process cap here is large.
      const result = spawnSync(bash!, ["-c", ORCHESTRATION_DARWIN_SH_SCRIPT, "sh", "60", "32", "100000", node, "-e", source], { env: {}, cwd: dir, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const out = JSON.parse(result.stdout) as { payload: string; argv: string[]; env: Record<string, string>; limits: string };
      expect(out.payload).toBe(payload);
      expect(existsSync(canary)).toBe(false);
      // bash re-exports SHLVL on exec; nothing else of the shell reaches node.
      expect(Object.keys(out.env).filter((key) => key !== "SHLVL")).toEqual([]);
      if (out.limits !== "") {
        expect(out.limits).toMatch(/Max cpu time\s+60\s+60/u);
        expect(out.limits).toMatch(/Max open files\s+32\s+32/u);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("orchestration darwin node resolution", () => {
  let dir: string;
  const executable = (name: string, body = "#!/bin/sh\n"): string => {
    const file = path.join(dir, name);
    writeFileSync(file, body);
    chmodSync(file, 0o755);
    return file;
  };
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-darwin-node-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("resolves a symlink to its realpath and records the identity", () => {
    const real = executable("node-a");
    const link = path.join(dir, "node");
    symlinkSync(real, link);
    const resolved = resolveDarwinNodeBinary(link);
    if (!resolved.ok) throw new Error(resolved.message);
    expect(resolved.path).toBe(real);
    expect(resolved.identity.link.symlinkTarget).toBe(real);
    expect(darwinNodeBinaryChange(resolved.identity)).toBeUndefined();
  });

  it("refuses a symlink swapped to another binary between resolve and use", () => {
    const a = executable("node-a");
    const b = executable("node-b");
    const link = path.join(dir, "node");
    symlinkSync(a, link);
    const launcher = darwinOrchestrationLauncher(link);
    expect(launcher.command({ nodeArgs: [], bootstrapSource: "0", limits: LIMITS }).args).toContain(a);
    unlinkSync(link);
    symlinkSync(b, link);
    expect(() => launcher.command({ nodeArgs: [], bootstrapSource: "0", limits: LIMITS })).toThrow(/refusing to launch: the node symlink .* points to/u);
  });

  it("refuses a swap through an intermediate directory symlink", () => {
    const one = path.join(dir, "one");
    const two = path.join(dir, "two");
    for (const d of [one, two]) {
      mkdirSync(d);
      writeFileSync(path.join(d, "node"), "#!/bin/sh\n");
      chmodSync(path.join(d, "node"), 0o755);
    }
    const bin = path.join(dir, "bin");
    symlinkSync(one, bin);
    const resolved = resolveDarwinNodeBinary(path.join(bin, "node"));
    if (!resolved.ok) throw new Error(resolved.message);
    unlinkSync(bin);
    symlinkSync(two, bin);
    expect(darwinNodeBinaryChange(resolved.identity)).toMatch(/resolves to .*two\/node, it resolved to .*one\/node/u);
  });

  it("refuses a real binary replaced by rename or rewritten in place", () => {
    const real = executable("node-a");
    const resolved = resolveDarwinNodeBinary(real);
    if (!resolved.ok) throw new Error(resolved.message);
    const other = executable("node-b", "#!/bin/sh\nexit 0\n");
    renameSync(other, real);
    expect(darwinNodeBinaryChange(resolved.identity)).toMatch(/was replaced/u);

    const again = resolveDarwinNodeBinary(real);
    if (!again.ok) throw new Error(again.message);
    writeFileSync(real, "#!/bin/sh\nexit 1\n# longer\n");
    expect(darwinNodeBinaryChange(again.identity)).toMatch(/was modified/u);
  });

  it("refuses a relative, missing, non-executable or group-writable binary", () => {
    expect(resolveDarwinNodeBinary("node")).toMatchObject({ ok: false, message: expect.stringMatching(/not absolute/u) });
    expect(resolveDarwinNodeBinary(path.join(dir, "missing"))).toMatchObject({ ok: false, message: expect.stringMatching(/cannot be resolved/u) });
    const plain = executable("plain");
    chmodSync(plain, 0o644);
    expect(resolveDarwinNodeBinary(plain)).toMatchObject({ ok: false, message: expect.stringMatching(/not executable/u) });
    const shared = executable("shared");
    chmodSync(shared, 0o775);
    expect(resolveDarwinNodeBinary(shared)).toMatchObject({ ok: false, message: expect.stringMatching(/writable by group or others/u) });
    expect(resolveDarwinNodeBinary(dir)).toMatchObject({ ok: false, message: expect.stringMatching(/not a regular file/u) });
    expect(() => darwinOrchestrationLauncher(plain)).toThrow(OrchestrationDarwinLaunchError);
  });
});

describe("orchestration darwin launcher command", () => {
  it("builds sandbox-exec -p <profile> /bin/sh -c <constant> sh <limits> <node> <flags> -e <bootstrap> with an empty env", () => {
    const node = realpathSync(process.execPath);
    const launcher = darwinOrchestrationLauncher(process.execPath);
    expect(launcher.kind).toBe("sandbox-exec");
    expect(launcher.enforcement).toBe(ORCHESTRATION_DARWIN_ENFORCEMENT);
    const bootstrap = "/* bootstrap constant */";
    const command = launcher.command({ nodeArgs: ["--permission", "--jitless"], bootstrapSource: bootstrap, limits: LIMITS });
    expect(command.file).toBe(ORCHESTRATION_SANDBOX_EXEC_PATH);
    expect(command.env).toEqual({});
    expect(command.cleanup).toBeUndefined();
    expect(command.args[0]).toBe("-p");
    expect(command.args[1]).toBe(orchestrationSandboxProfile({ nodePath: node }));
    expect(command.args.slice(2)).toEqual(["/bin/sh", "-c", ORCHESTRATION_DARWIN_SH_SCRIPT, "sh", "60", "32", "8", node, "--permission", "--jitless", "-e", bootstrap]);
  });

  it("refuses limits that are not positive integers", () => {
    const launcher = darwinOrchestrationLauncher(process.execPath);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => launcher.command({ nodeArgs: [], bootstrapSource: "0", limits: { ...LIMITS, cpuSeconds: bad } })).toThrow(/cpuSeconds limit/u);
    }
  });

  it("records how each limit is enforced, with memory bounded by the RSS watchdog", () => {
    expect(Object.keys(ORCHESTRATION_DARWIN_ENFORCEMENT).sort()).toEqual(["addressSpaceBytes", "cpuSeconds", "memoryBytes", "openFiles", "processes"]);
    expect(ORCHESTRATION_DARWIN_ENFORCEMENT.memoryBytes).toMatch(/RSS watchdog/u);
    expect(ORCHESTRATION_DARWIN_ENFORCEMENT.addressSpaceBytes).toMatch(/not enforced by the OS on darwin/u);
  });
});

describe("orchestration RSS watchdog", () => {
  const children: ChildProcess[] = [];
  const idleChild = (): ChildProcess => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: {} });
    children.push(child);
    return child;
  };
  const exited = (child: ChildProcess): Promise<NodeJS.Signals | null> =>
    child.exitCode !== null || child.signalCode !== null ? Promise.resolve(child.signalCode) : new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
  afterEach(() => {
    for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });

  it("sends SIGKILL when the sampled RSS is over the cap", async () => {
    const child = idleChild();
    const cap = 64 * 1024 * 1024;
    const kills: Array<[number, string]> = [];
    let samples = 0;
    startRssWatchdog(child.pid!, cap, (rss, reason) => kills.push([rss, reason]), {
      intervalMs: 10,
      sample: () => (++samples < 3 ? cap - 1 : cap + 4096)
    });
    expect(await exited(child)).toBe("SIGKILL");
    expect(kills).toEqual([[cap + 4096, "over_cap"]]);
    expect(samples).toBe(3);
  });

  it("leaves a child below the cap running", async () => {
    const child = idleChild();
    const cap = 64 * 1024 * 1024;
    let samples = 0;
    const watchdog = startRssWatchdog(child.pid!, cap, () => {
      throw new Error("killed below the cap");
    }, { intervalMs: 10, sample: async () => { samples += 1; return cap; } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    watchdog.stop();
    expect(samples).toBeGreaterThanOrEqual(5);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    const after = samples;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(samples).toBe(after);
  });

  it("kills when the sampler fails, and stops when the process is gone", async () => {
    const child = idleChild();
    const kills: Array<[number, string]> = [];
    startRssWatchdog(child.pid!, 1024, (rss, reason) => kills.push([rss, reason]), {
      intervalMs: 10,
      sample: () => {
        throw new Error("ps failed");
      }
    });
    expect(await exited(child)).toBe("SIGKILL");
    expect(kills).toEqual([[Number.NaN, "unmeasurable"]]);

    let samples = 0;
    startRssWatchdog(child.pid!, 1024, () => {
      throw new Error("killed a gone process");
    }, { intervalMs: 10, sample: () => { samples += 1; return undefined; } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(samples).toBe(1);
  });

  it("samples a live process with ps and reports a reaped one as gone", async () => {
    const own = await sampleOrchestrationChildRss(process.pid);
    expect(own).toBeGreaterThan(1024 * 1024);
    const child = idleChild();
    const pid = child.pid!;
    child.kill("SIGKILL");
    await exited(child);
    expect(await sampleOrchestrationChildRss(pid)).toBeUndefined();
  });

  it("kills a real child whose ps-sampled RSS passes the cap", async () => {
    const child = spawn(process.execPath, ["-e", "const keep = []; setInterval(() => keep.push(Buffer.alloc(8 * 1024 * 1024, 1)), 20)"], { stdio: "ignore", env: {} });
    children.push(child);
    const cap = 128 * 1024 * 1024;
    const kills: number[] = [];
    const started = Date.now();
    startRssWatchdog(child.pid!, cap, (rss) => kills.push(rss), { intervalMs: 50 });
    expect(await exited(child)).toBe("SIGKILL");
    expect(kills).toHaveLength(1);
    expect(kills[0]).toBeGreaterThan(cap);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);
});
