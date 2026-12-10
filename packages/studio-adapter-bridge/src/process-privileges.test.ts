// Layout H hand-off privileges: the child starts through /usr/bin/setpriv run AS the child (uid and gid in the spawn options, so libuv drops them
// before the exec), the host refuses a start when it is not itself running with no_new_privs or when setpriv is missing, and each child's
// /proc status is checked right after the spawn. All with
// seams, so no root is needed; the root-only case starts a real child as a fresh system user.
import { execFileSync, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as proc from "./process.js";

const REFUSED = /^bridge child privileges refused$/;
const OWNER = { uid: 2001, gid: 2002 };
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scratch(): string { const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bridge-privs-"))); chmodSync(root, 0o755); roots.push(root); return root; }

// The host's own status is real except NoNewPrivs (a test runner is not launched under it); a child's is exactly as read.
const realStatus = (pid: number | string): string => { const text = readFileSync(`/proc/${pid}/status`, "utf8"); return pid === "self" ? text.replace(/^NoNewPrivs:\t0$/m, "NoNewPrivs:\t1") : text; };
type Seams = Record<string, unknown>;
const start = (options: unknown, seams: Seams): Promise<unknown> =>
  ((proc as unknown as Record<string, unknown>).startBridgeProcessWithSeams as (o: unknown, s: unknown) => Promise<unknown>)(options, seams);

const status = (fields: Record<string, string>): string => Object.entries({ Name: "x", NoNewPrivs: "1", CapInh: "0".repeat(16), CapPrm: "0".repeat(16), CapEff: "0".repeat(16), CapBnd: "0".repeat(16), CapAmb: "0".repeat(16), Uid: "2001\t2001\t2001\t2001", Gid: "2002\t2002\t2002\t2002", Groups: "", ...fields })
  .map(([key, value]) => `${key}:\t${value}`).join("\n") + "\n";
const DROPPED = status({});
const FAKE_PID = 2 ** 31 - 2;

interface Rig { readonly root: string; readonly calls: string[]; readonly spawns: Array<{ program: string; args: string[]; options: Record<string, unknown> }>; readonly logs: string[]; readonly options: Record<string, unknown> }
function rig(argv = [process.execPath, "-e", "0"], owner?: { uid: number; gid: number }): Rig {
  const root = scratch(), agent = path.join(root, "agent");
  mkdirSync(agent);
  return { root, calls: [], spawns: [], logs: [], options: { command: { argv, cwd: agent, env: [] }, root, dataDir: path.join(root, ".omega", "bridge", "process"), environment: {}, ...(owner === undefined ? {} : { childOwner: owner }), output: () => undefined } };
}
const fakeChild = (extra: Record<string, unknown> = {}): ChildProcess => Object.assign(new EventEmitter(), { pid: FAKE_PID, exitCode: null, signalCode: null, stdout: null, stderr: null, stdin: null, kill: () => true }, extra) as unknown as ChildProcess;
const HOST_BND = "00000000000000eb";
function seams(h: Rig, extra: Seams): Seams {
  return {
    prepareChildDataDirs: () => { h.calls.push("prep"); },
    access: () => { h.calls.push("access"); },
    log: (line: string) => { h.logs.push(line); },
    sleep: async () => undefined,
    ...extra
  };
}
const recordingSpawn = (h: Rig, child: () => ChildProcess): Seams["spawn"] => (program: string, args: string[], options: Record<string, unknown>): ChildProcess => {
  h.calls.push("spawn"); h.spawns.push({ program, args, options }); return child();
};
const SENTINEL = new Error("sentinel-spawn");

describe("PRIVS: a hand-off child starts through setpriv", () => {
  it("PRIVS-HANDOFF-SPAWNS-SETPRIV-WITH-EXACT-FLAGS: command /usr/bin/setpriv, the flags in order, then the original command; no uid or gid in the options", async () => {
    const h = rig([process.execPath, "-e", "0", "arg"], OWNER);
    await expect(start(h.options, seams(h, { readStatus: () => status({}), spawn: recordingSpawn(h, () => { throw SENTINEL; }) }))).rejects.toBe(SENTINEL);
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]!.program).toBe("/usr/bin/setpriv");
    expect(h.spawns[0]!.args).toEqual(["--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--", process.execPath, "-e", "0", "arg"]);
    for (const flag of ["--reuid", "--regid", "--clear-groups", "--bounding-set"]) expect(h.spawns[0]!.args.some((arg) => arg.startsWith(flag))).toBe(false);
    expect(h.spawns[0]!.options).toMatchObject({ uid: 2001, gid: 2002 });
    expect(h.spawns[0]!.options).toMatchObject({ shell: false, stdio: ["pipe", "pipe", "pipe"] });
    expect(h.calls).toEqual(["access", "prep", "spawn"]);
  });

  it("PRIVS-SETPRIV-MISSING-REFUSES-BEFORE-ANY-MKDIR: no prepare (mkdir or chown) and no spawn, the fixed message, and the log names the reason", async () => {
    const h = rig(undefined, OWNER);
    await expect(start(h.options, seams(h, { readStatus: () => status({}), access: () => { h.calls.push("access"); throw new Error("ENOENT"); }, spawn: recordingSpawn(h, fakeChild) }))).rejects.toThrow(REFUSED);
    expect(h.calls).toEqual(["access"]);
    expect(readdirSync(h.root)).toEqual(["agent"]);
    expect(h.logs.join("\n")).toContain("/usr/bin/setpriv is missing or not executable");
  });

  it("PRIVS-SAME-IDENTITY-UNCHANGED: a start with no hand-off spawns the original command directly with no setpriv and no status read", async () => {
    for (const owner of [undefined, { uid: process.getuid!(), gid: process.getgid!() }]) {
      const h = rig([process.execPath, "-e", "0"], owner);
      await expect(start(h.options, seams(h, { readStatus: () => { throw new Error("must not read"); }, spawn: recordingSpawn(h, () => { throw SENTINEL; }) }))).rejects.toBe(SENTINEL);
      expect(h.spawns[0]!.program).toBe(process.execPath);
      expect(h.spawns[0]!.args).toEqual(["-e", "0"]);
      expect(h.calls).toEqual(["spawn"]);
    }
  });
});

describe("PRIVS-HOST: the host must itself run with no_new_privs", () => {
  it("PRIVS-HOST-NNP-0-AND-UNREADABLE-REFUSE-BEFORE-ANY-MKDIR-OR-SPAWN: both refuse with the fixed message and the reason in the log", async () => {
    for (const read of [() => status({ NoNewPrivs: "0" }), () => { throw new Error("EACCES"); }]) {
      const h = rig(undefined, OWNER);
      await expect(start(h.options, seams(h, { readStatus: read, spawn: recordingSpawn(h, fakeChild) }))).rejects.toThrow(REFUSED);
      expect(h.calls).toEqual([]);
      expect(readdirSync(h.root)).toEqual(["agent"]);
      expect(h.logs.join("\n")).toContain("host is not running with no_new_privs");
    }
  });

  it("PRIVS-HOST-NNP-1-PROCEEDS: the host status is read as self, then preparation and spawn run", async () => {
    const h = rig(undefined, OWNER), reads: Array<number | string> = [];
    await expect(start(h.options, seams(h, { readStatus: (pid: number | string) => { reads.push(pid); return status({ NoNewPrivs: "1", CapBnd: HOST_BND }); }, spawn: recordingSpawn(h, () => { throw SENTINEL; }) }))).rejects.toBe(SENTINEL);
    expect(reads).toEqual(["self"]);
    expect(h.calls).toEqual(["access", "prep", "spawn"]);
  });
});

describe("PRIVS-CHILD: each child's /proc status is checked after the spawn", () => {
  const hostOrChild = (h: Rig, child: () => string) => (pid: number | string): string => { h.calls.push(`status:${String(pid)}`); return pid === "self" ? status({ CapBnd: HOST_BND }) : child(); };

  it("PRIVS-CHILD-STATUS-MISMATCH-KILLS-AND-REFUSES: NoNewPrivs 0, then a CapBnd bit outside the host's, a Uid, a Gid, each other cap set, Groups, then unreadable: each kills the child, refuses, and names the field", async () => {
    const cases: Array<[() => string, string]> = [
      [() => status({ NoNewPrivs: "0" }), "NoNewPrivs"],
      [() => status({ CapBnd: "0000000000000100" }), "CapBnd"],
      [() => status({ Uid: "2001\t2001\t0\t2001" }), "Uid"],
      [() => status({ Gid: "0\t2002\t2002\t2002" }), "Gid"],
      [() => status({ CapEff: "0000000000000001" }), "CapEff"],
      [() => status({ CapInh: "0000000000000001" }), "CapInh"],
      [() => status({ CapPrm: "0000000000000001" }), "CapPrm"],
      [() => status({ CapAmb: "0000000000000001" }), "CapAmb"],
      [() => status({ Groups: "2002 0" }), "Groups"],
      [() => { throw new Error("ENOENT"); }, "status unreadable"]
    ];
    for (const [child, field] of cases) {
      const h = rig(undefined, OWNER), killed: Array<[number, unknown]> = [];
      vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => { killed.push([pid, signal]); return true; }) as typeof process.kill);
      await expect(start(h.options, seams(h, { readStatus: hostOrChild(h, child), spawn: recordingSpawn(h, fakeChild) }))).rejects.toThrow(REFUSED);
      expect(killed).toContainEqual([-FAKE_PID, "SIGKILL"]);
      expect(h.logs.join("\n")).toContain(`bridge child start refused: ${field}`);
      vi.restoreAllMocks();
    }
  });

  it("PRIVS-CHILD-STATUS-RETRIES-WHILE-SETPRIV-EXECS: a status that is not yet dropped, then dropped, passes; the groups line may be empty or the child's gid", async () => {
    for (const groups of ["", "2002", "2002 "]) {
      const h = rig(undefined, OWNER);
      let reads = 0;
      const child = fakeChild();
      const started = await start(h.options, seams(h, { readStatus: hostOrChild(h, () => { reads += 1; return reads < 3 ? status({ NoNewPrivs: "0", CapBnd: "000001ffffffffff" }) : status({ Groups: groups, CapBnd: HOST_BND }); }), spawn: recordingSpawn(h, () => child) })) as { stop(): void; exited: Promise<unknown> };
      expect(reads).toBe(3);
      expect(h.logs).toEqual([]);
      vi.spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill);
      child.emit("close", 0, null);
      await started.exited;
    }
  });
});

describe("PRIVS-CHILD-2: bounding subset, exit, stderr, kill", () => {
  const childStatus = (h: Rig, child: () => string) => (pid: number | string): string => { h.calls.push(`status:${String(pid)}`); return pid === "self" ? status({ CapBnd: HOST_BND }) : child(); };
  const quietKill = (): Array<[number, unknown]> => {
    const killed: Array<[number, unknown]> = [];
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => { killed.push([pid, signal]); return true; }) as typeof process.kill);
    return killed;
  };

  it("PRIVS-CHILD-CAPBND-SUBSET: a bit outside the host's refuses and names CapBnd; equal, and a strict subset, pass", async () => {
    const h = rig(undefined, OWNER);
    quietKill();
    await expect(start(h.options, seams(h, { readStatus: childStatus(h, () => status({ CapBnd: "00000000000001eb" })), spawn: recordingSpawn(h, () => fakeChild()) }))).rejects.toThrow(REFUSED);
    expect(h.logs.join("\n")).toContain("bridge child start refused: CapBnd");
    for (const bounding of [HOST_BND, "0000000000000021", "0000000000000000"]) {
      const g = rig(undefined, OWNER), child = fakeChild();
      const started = await start(g.options, seams(g, { readStatus: childStatus(g, () => status({ CapBnd: bounding })), spawn: recordingSpawn(g, () => child) })) as { exited: Promise<unknown> };
      expect(g.logs).toEqual([]);
      child.emit("close", 0, null);
      await started.exited;
    }
  });

  it("PRIVS-CHILD-UID-GID-MISMATCH-REFUSES: each of the four Uid and Gid fields must be the owner's, in the real status format", async () => {
    for (const [fields, name] of [[{ Uid: "2001\t2001\t2001\t0" }, "Uid"], [{ Uid: "0\t2001\t2001\t2001" }, "Uid"], [{ Gid: "2002\t2002\t0\t2002" }, "Gid"], [{ Gid: "2002\t2002\t2002\t0" }, "Gid"]] as Array<[Record<string, string>, string]>) {
      const h = rig(undefined, OWNER);
      quietKill();
      await expect(start(h.options, seams(h, { readStatus: childStatus(h, () => status(fields)), spawn: recordingSpawn(h, () => fakeChild()) }))).rejects.toThrow(REFUSED);
      expect(h.logs.join("\n")).toContain(`bridge child start refused: ${name}`);
      vi.restoreAllMocks();
    }
  });

  it("PRIVS-CHILD-EXITED-MID-CHECK-REFUSES: a child that has exited is refused with 'child exited', before a read and after a passing read", async () => {
    const before = rig(undefined, OWNER);
    quietKill();
    await expect(start(before.options, seams(before, { readStatus: childStatus(before, () => status({})), spawn: recordingSpawn(before, () => fakeChild({ exitCode: 127 })) }))).rejects.toThrow(REFUSED);
    expect(before.logs.join("\n")).toMatch(/bridge child start refused: child exited exit code 127/);
    vi.restoreAllMocks();
    const after = rig(undefined, OWNER), child = fakeChild();
    quietKill();
    await expect(start(after.options, seams(after, { readStatus: childStatus(after, () => { Object.assign(child, { signalCode: "SIGKILL" }); return status({}); }), spawn: recordingSpawn(after, () => child) }))).rejects.toThrow(REFUSED);
    expect(after.logs.join("\n")).toMatch(/bridge child start refused: child exited signal SIGKILL/);
  });

  it("PRIVS-CHILD-STDERR-LAST-LINE-IN-REFUSAL-LOG: setpriv's last stderr line is in the log", async () => {
    const h = rig(undefined, OWNER), stderr = new PassThrough(), child = fakeChild({ stderr });
    quietKill();
    await expect(start(h.options, seams(h, {
      readStatus: childStatus(h, () => { stderr.write("setpriv: first\nsetpriv: operation not permitted\n"); return status({ NoNewPrivs: "0" }); }),
      sleep: async () => { await new Promise<void>((resolve) => { setImmediate(resolve); }); },
      spawn: recordingSpawn(h, () => child)
    }))).rejects.toThrow(REFUSED);
    expect(h.logs.join("\n")).toContain("setpriv: operation not permitted");
    expect(h.logs.join("\n")).not.toContain("setpriv: first");
  });

  it("PRIVS-KILL-EPERM-REFUSES-FURTHER-STARTS: a group kill that throws EPERM is logged as 'kill failed' and the next start is refused", async () => {
    const h = rig(undefined, OWNER);
    vi.spyOn(process, "kill").mockImplementation((() => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); }) as typeof process.kill);
    try {
      await expect(start(h.options, seams(h, { readStatus: childStatus(h, () => status({ NoNewPrivs: "0" })), spawn: recordingSpawn(h, () => fakeChild()) }))).rejects.toThrow(REFUSED);
      expect(h.logs.join("\n")).toContain("kill failed");
      const next = rig(undefined, OWNER);
      await expect(start(next.options, seams(next, { readStatus: () => status({}), spawn: recordingSpawn(next, () => fakeChild()) }))).rejects.toThrow(/bridge starts are refused/);
      expect(next.calls).toEqual([]);
    } finally { vi.restoreAllMocks(); proc.allowBridgeStarts(); }
  });

  it("PRIVS-KILL-ESRCH-IS-QUIET: a group that is already gone does not refuse later starts", async () => {
    const h = rig(undefined, OWNER);
    vi.spyOn(process, "kill").mockImplementation((() => { throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); }) as typeof process.kill);
    await expect(start(h.options, seams(h, { readStatus: childStatus(h, () => status({ NoNewPrivs: "0" })), spawn: recordingSpawn(h, () => fakeChild()) }))).rejects.toThrow(REFUSED);
    expect(h.logs.join("\n")).not.toContain("kill failed");
    const next = rig(undefined, OWNER);
    await expect(start(next.options, seams(next, { readStatus: () => status({}), spawn: recordingSpawn(next, () => { throw SENTINEL; }) }))).rejects.toBe(SENTINEL);
  });
});

describe.skipIf(process.getuid?.() !== 0 || process.platform !== "linux" || spawnSync("cc", ["--version"]).error !== undefined)("PRIVS-LD: the child's env is read only by the child", () => {
  it("PRIVS-LD-PRELOAD-AUDIT-NEVER-RUN-AS-HOST: LD_PRELOAD and LD_AUDIT shared objects only ever run as the child uid, and GLIBC_TUNABLES changes nothing", async (context) => {
    const suffix = Math.random().toString(36).slice(2, 8), user = `omegald${suffix}`;
    const added = spawnSync("useradd", ["--system", "--user-group", "--no-create-home", user]);
    if (added.error !== undefined || added.status !== 0) { context.skip(); return; }
    const top = path.join("/srv", `omega-ld-${suffix}`);
    try {
      const uid = Number(execFileSync("id", ["-u", user]).toString()), gid = Number(execFileSync("id", ["-g", user]).toString());
      mkdirSync(path.join(top, "agent"), { recursive: true });
      chmodSync(top, 0o755); chmodSync(path.join(top, "agent"), 0o755);
      const source = path.join(top, "agent", "mark.c"), object = path.join(top, "agent", "mark.so");
      writeFileSync(source, '#include <stdio.h>\n#include <stdlib.h>\n#include <unistd.h>\n__attribute__((constructor)) static void mark(void){ char n[512]; snprintf(n,sizeof n,"%s.%d",getenv("MARK_BASE")?getenv("MARK_BASE"):"/tmp/mark",(int)getpid()); FILE*f=fopen(n,"w"); if(f){fprintf(f,"%d\\n",(int)geteuid()); fclose(f);} }\n');
      execFileSync("cc", ["-shared", "-fPIC", "-o", object, source]);
      chmodSync(object, 0o755);
      const variables: Array<[string, string]> = [["LD_PRELOAD", object], ["LD_AUDIT", object]];
      for (const [name, value] of variables) {
        const base = path.join(top, `marker-${name}`);
        const environment = { [name]: value, GLIBC_TUNABLES: "glibc.malloc.check=3", MARK_BASE: base };
        const started = await start({ command: { argv: [process.execPath, "-e", "0"], cwd: path.join(top, "agent"), env: Object.keys(environment) }, root: top, dataDir: path.join(top, "bridge", "process"), environment, childOwner: { uid, gid }, output: () => undefined },
          { readStatus: realStatus }).catch(() => undefined) as { exited: Promise<unknown> } | undefined;
        await started?.exited;
        for (const file of readdirSync(top).filter((entry) => entry.startsWith(`marker-${name}.`))) expect(readFileSync(path.join(top, file), "utf8").trim()).toBe(String(uid));
      }
    } finally { rmSync(top, { recursive: true, force: true }); spawnSync("userdel", [user]); }
  });
});

describe.skipIf(process.getuid?.() !== 0 || process.platform !== "linux")("PRIVS-ROOT: a real child as a fresh system user", () => {
  it("PRIVS-ROOT-CHILD-STATUS: NoNewPrivs 1, CapEff/CapPrm/CapInh/CapAmb 0, CapBnd within the host's, all four Uid and Gid fields the child's, and Groups only its gid", async (context) => {
    const suffix = Math.random().toString(36).slice(2, 8), user = `omegapv${suffix}`;
    const added = spawnSync("useradd", ["--system", "--user-group", "--no-create-home", user]);
    if (added.error !== undefined || added.status !== 0) { context.skip(); return; }
    const top = path.join("/srv", `omega-pv-${suffix}`);
    try {
      const uid = Number(execFileSync("id", ["-u", user]).toString()), gid = Number(execFileSync("id", ["-g", user]).toString());
      mkdirSync(path.join(top, "agent"), { recursive: true });
      chmodSync(top, 0o755); chmodSync(path.join(top, "agent"), 0o755);
      const dump = `const fs=require("fs");fs.writeFileSync(${JSON.stringify(path.join(top, "status"))},fs.readFileSync("/proc/self/status"));fs.chmodSync(${JSON.stringify(path.join(top, "status"))},0o644)`;
      const started = await start({ command: { argv: [process.execPath, "-e", dump], cwd: path.join(top, "agent"), env: [] }, root: top, dataDir: path.join(top, "bridge", "process"), environment: {}, childOwner: { uid, gid }, output: () => undefined },
        { readStatus: realStatus }) as { exited: Promise<unknown> };
      await started.exited;
      const text = readFileSync(path.join(top, "status"), "utf8");
      const field = (name: string): string => new RegExp(`^${name}:\\t(.*)$`, "m").exec(text)?.[1]?.trim() ?? "";
      expect(field("NoNewPrivs")).toBe("1");
      for (const name of ["CapEff", "CapPrm", "CapInh", "CapAmb"]) expect(field(name)).toMatch(/^0+$/);
      const hostBounding = BigInt(`0x${/^CapBnd:\t(\S+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? "0"}`);
      expect(BigInt(`0x${field("CapBnd")}`) & ~hostBounding).toBe(0n);
      expect(field("Uid").split(/\s+/)).toEqual([String(uid), String(uid), String(uid), String(uid)]);
      expect(field("Gid").split(/\s+/)).toEqual([String(gid), String(gid), String(gid), String(gid)]);
      expect(field("Groups").split(/\s+/).filter(Boolean).every((item) => item === String(gid))).toBe(true);
          } finally { rmSync(top, { recursive: true, force: true }); spawnSync("userdel", [user]); }
  });
});
