// The host prepares a hand-off child's own bridge data directory BEFORE the uid drop: the child cannot search a host-owned 0700
// parent, so its own mkdir would fail. Non-root tests use seams (current ids, lstat/fstat, fchown, the group database) over a
// scratch directory; the ROOT test runs the real thing as root with a throwaway system user.
import { execFileSync, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, fchmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, lstatSync, fstatSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as proc from "./process.js";

const REFUSED = /bridge data directory refused/;
const HOST_UID = process.getuid?.() ?? -1, HOST_GID = process.getgid?.() ?? -1;
const CHILD = { uid: 52001, gid: 52002 };

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bridge-hostdata-")));
  chmodSync(root, 0o755);
  roots.push(root);
  return root;
}

interface Harness {
  readonly root: string;
  readonly calls: Array<[number, number]>;
  readonly mkdirs: string[];
  readonly lstatOverrides: Map<string, Record<string, unknown>>;
  readonly fstatOverrides: Map<string, Record<string, unknown>>;
  hostGroups: number[];
  group: { members: string[] } | undefined;
  passwd: Array<{ name: string; uid: number; gid: number }>;
  io(): Record<string, unknown>;
}

/** Components above the scratch root look like root-owned 0755 directories; everything inside is real. */
function harness(): Harness {
  const root = scratch();
  const calls: Array<[number, number]> = [];
  const lstatOverrides = new Map<string, Record<string, unknown>>();
  const fstatOverrides = new Map<string, Record<string, unknown>>();
  const state: Harness = {
    root, calls, mkdirs: [], lstatOverrides, fstatOverrides, hostGroups: [HOST_GID], group: { members: [] },
    passwd: [{ name: "root", uid: 0, gid: 0 }, { name: "hostuser", uid: HOST_UID, gid: HOST_GID }, { name: "omegachild", uid: CHILD.uid, gid: CHILD.gid }],
    io() {
      return {
        current: { uid: HOST_UID, gid: HOST_GID },
        lstat: (target: string) => {
          const override = lstatOverrides.get(target);
          const inside = target === root || target.startsWith(root + path.sep);
          if (!inside && override === undefined) return { uid: 0, gid: 0, mode: 0o40755, isSymbolicLink: () => false, isDirectory: () => true };
          const real = lstatSync(target);
          if (override === undefined) return real;
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, override);
        },
        fstat: (descriptor: number) => {
          const real = fstatSync(descriptor);
          let target = "";
          try { target = readlinkSync(`/proc/self/fd/${descriptor}`); } catch { /* not linux */ }
          const override = fstatOverrides.get(target);
          return override === undefined ? real : Object.assign(Object.create(Object.getPrototypeOf(real)), real, override);
        },
        fchown: (_descriptor: number, uid: number, gid: number) => { calls.push([uid, gid]); },
        hostGroups: () => state.hostGroups,
        group: () => state.group,
        passwd: () => state.passwd
      };
    }
  };
  return state;
}
const prepare = (dataDir: string, owner: { uid: number; gid: number }, h: Harness): void =>
  (proc as unknown as { prepareChildDataDirs: (d: string, o: unknown, io: unknown) => void }).prepareChildDataDirs(dataDir, owner, h.io());
const mode = (target: string): number => statSync(target).mode & 0o777;
// A hand-off start reads the host's own /proc/self/status first: these tests present a host that runs with no_new_privs (the real status is not the subject here).
const NNP_HOST = (pid: number | string): string => { if (pid === "self") return "NoNewPrivs:\t1\nCapBnd:\tffffffffffffffff\n"; throw new Error("no child status here"); };
function internalStart(): ((options: unknown, seams: unknown) => Promise<unknown>) {
  const start = ((proc as unknown as Record<string, unknown>).startBridgeProcessWithSeams ?? proc.startBridgeProcess) as (options: unknown, seams: unknown) => Promise<unknown>;
  return (options, seams) => start(options, { readStatus: NNP_HOST, ...(seams as Record<string, unknown>) });
}


describe("HOSTDATA: the host prepares the child's data directory", () => {
  it("HOSTDATA-FRESH-DIR-0700-CHOWNED-TO-CHILD: dataDir 0700 for the child; its missing parent 0710, the host's, group = the child's", () => {
    const h = harness(), parent = path.join(h.root, "bridge"), dataDir = path.join(parent, "process");
    prepare(dataDir, CHILD, h);
    expect(mode(dataDir)).toBe(0o700);
    expect(mode(parent)).toBe(0o710);
    expect(h.calls).toEqual([[HOST_UID, CHILD.gid], [CHILD.uid, CHILD.gid]]);
  });

  it("HOSTDATA-SYMLINK-REFUSED: a symlinked dataDir, then a symlinked parent, refuse with no ownership change", () => {
    const h = harness(), elsewhere = path.join(h.root, "elsewhere");
    mkdirSync(elsewhere);
    const parent = path.join(h.root, "bridge");
    mkdirSync(parent, { mode: 0o700 });
    symlinkSync(elsewhere, path.join(parent, "process"));
    expect(() => prepare(path.join(parent, "process"), CHILD, h)).toThrow(REFUSED);
    const real = path.join(h.root, "real");
    mkdirSync(real);
    symlinkSync(real, path.join(h.root, "linked"));
    expect(() => prepare(path.join(h.root, "linked", "process"), CHILD, h)).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
  });

  it("HOSTDATA-EXISTING-DIR-OWNER-CHECKED: host-owned empty ends chowned; child-owned is repaired; non-empty host-owned and a foreign owner refuse", () => {
    const h = harness(), parent = path.join(h.root, "bridge"), dataDir = path.join(parent, "process");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    prepare(dataDir, CHILD, h);
    expect(mode(parent)).toBe(0o710);
    expect(mode(dataDir)).toBe(0o700);
    expect(h.calls).toEqual([[HOST_UID, CHILD.gid], [CHILD.uid, CHILD.gid]]);

    const repaired = harness(), repairedDir = path.join(repaired.root, "bridge", "process");
    mkdirSync(repairedDir, { recursive: true });
    chmodSync(repairedDir, 0o755);
    repaired.fstatOverrides.set(repairedDir, { uid: CHILD.uid });
    prepare(repairedDir, CHILD, repaired);
    expect(mode(repairedDir)).toBe(0o700);
    expect(repaired.calls).toContainEqual([CHILD.uid, CHILD.gid]);

    const full = harness(), fullDir = path.join(full.root, "bridge", "process");
    mkdirSync(fullDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(fullDir, "keep"), "x");
    expect(() => prepare(fullDir, CHILD, full)).toThrow(REFUSED);
    expect(full.calls).toEqual([]);

    const foreign = harness(), foreignDir = path.join(foreign.root, "bridge", "process");
    mkdirSync(foreignDir, { recursive: true, mode: 0o700 });
    foreign.fstatOverrides.set(foreignDir, { uid: 9999 });
    expect(() => prepare(foreignDir, CHILD, foreign)).toThrow(REFUSED);
  });

  it("HOSTDATA-WRITABLE-OR-CHILD-OWNED-ANCESTOR-REFUSED: an o+w ancestor, a child-owned ancestor and a g+w ancestor of the child's group each refuse", () => {
    for (const override of [{ mode: 0o41777 }, { mode: 0o40757 }, { uid: CHILD.uid, mode: 0o40755 }, { gid: CHILD.gid, mode: 0o40775 }]) {
      const h = harness(), ancestor = path.join(h.root, "a");
      mkdirSync(ancestor);
      h.lstatOverrides.set(ancestor, { ...override, isSymbolicLink: () => false, isDirectory: () => true });
      expect(() => prepare(path.join(ancestor, "data"), CHILD, h)).toThrow(REFUSED);
      expect(h.calls).toEqual([]);
      expect(() => statSync(path.join(ancestor, "data"))).toThrow();
    }
  });

  const gidRefused = (name: string, arrange: (h: Harness) => { uid: number; gid: number }): void => {
    it(name, () => {
      const h = harness(), owner = arrange(h);
      expect(() => prepare(path.join(h.root, "bridge", "process"), owner, h)).toThrow(REFUSED);
      expect(h.calls).toEqual([]);
      expect(() => statSync(path.join(h.root, "bridge"))).toThrow();
    });
  };
  gidRefused("HOSTDATA-GID-ZERO-REFUSED: group 0", (h) => { h.passwd.push({ name: "zero", uid: 52005, gid: 0 }); return { uid: 52005, gid: 0 }; });
  gidRefused("HOSTDATA-GID-IS-HOST-GROUP-REFUSED: the host's gid", () => ({ uid: CHILD.uid, gid: HOST_GID }));
  gidRefused("HOSTDATA-GID-IS-HOST-GROUP-REFUSED: a host supplementary gid", (h) => { h.hostGroups = [HOST_GID, CHILD.gid]; return CHILD; });
  gidRefused("HOSTDATA-GID-GROUP-HAS-OTHER-MEMBER-REFUSED: another member in the group entry", (h) => { h.group = { members: ["omegachild", "intruder"] }; return CHILD; });
  gidRefused("HOSTDATA-GID-OTHER-PRIMARY-USER-REFUSED: another user has the gid as primary", (h) => { h.passwd.push({ name: "other", uid: 52009, gid: CHILD.gid }); return CHILD; });
  gidRefused("HOSTDATA-GID-CHILD-NOT-IN-PASSWD-REFUSED: the child uid does not resolve", (h) => { h.passwd = h.passwd.filter((entry) => entry.uid !== CHILD.uid); return CHILD; });

  it("HOSTDATA-GID-PRIVATE-GROUP-PASSES: a group listing only the child, with no other primary user, passes", () => {
    const h = harness();
    h.group = { members: ["omegachild"] };
    expect(() => prepare(path.join(h.root, "bridge", "process"), CHILD, h)).not.toThrow();
    expect(h.calls.length).toBe(2);
  });

  const seamed = (h: Harness, calls: string[], options: { spawn?: unknown; prepare?: unknown }): Promise<unknown> => {
    const agent = path.join(h.root, "agent");
    mkdirSync(agent, { recursive: true });
    const run = internalStart();
    return run({
      command: { argv: [process.execPath, "-e", "0"], cwd: agent, env: [] }, root: h.root, dataDir: path.join(h.root, ".omega", "bridge", "process"), environment: {},
      childOwner: { uid: 2001, gid: 2002 }, output: () => undefined
    }, { spawn: options.spawn, prepareChildDataDirs: options.prepare });
  };

  it("HOSTDATA-SPAWN-GETS-CHILD-IDS-AFTER-PREP: preparation runs first, then spawn gets exactly the child's uid and gid", async () => {
    const h = harness(), calls: string[] = [], sentinel = new Error("sentinel-spawn");
    let spawnOptions: Record<string, unknown> | undefined, spawnProgram = "", spawnArgs: string[] = [];
    h.passwd = [...h.passwd, { name: "c2001", uid: 2001, gid: 2002 }];
    const attempt = seamed(h, calls, {
      prepare: (dataDir: string, owner: { uid: number; gid: number }) => { calls.push("prep"); prepare(dataDir, owner, h); },
      spawn: (program: string, args: string[], options: Record<string, unknown>): ChildProcess => { calls.push("spawn"); spawnProgram = program; spawnArgs = args; spawnOptions = options; throw sentinel; }
    });
    await expect(attempt).rejects.toBe(sentinel);
    expect(calls).toEqual(["prep", "spawn"]);
    // INTENDED-CHANGE (round 2): setpriv runs as the child (libuv drops the ids in the fork), so the ids are in the spawn options again.
    expect(spawnProgram).toBe("/usr/bin/setpriv");
    expect(spawnArgs.slice(0, 3)).toEqual(["--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all"]);
    expect(spawnOptions).toMatchObject({ uid: 2001, gid: 2002 });
  });

  it("HOSTDATA-REFUSAL-NEVER-SPAWNS: a refused preparation rejects with the fixed message and spawns nothing", async () => {
    const h = harness(), calls: string[] = [];
    await expect(seamed(h, calls, { spawn: () => { calls.push("spawn"); throw new Error("must not spawn"); } })).rejects.toThrow(REFUSED);
    expect(calls).toEqual([]);
  });

  it("HOSTDATA-SAME-IDENTITY-UNCHANGED: without an owner, or with the host's own, dataDir and bridge stay 0700 and nothing is chowned", async () => {
    for (const childOwner of [undefined, { uid: HOST_UID, gid: HOST_GID }]) {
      const root = scratch(), agent = path.join(root, "agent"), dataDir = path.join(root, "bridge", "process");
      mkdirSync(agent);
      const started = await proc.startBridgeProcess({
        command: { argv: [process.execPath, "-e", "0"], cwd: agent, env: [] }, root, dataDir, environment: {}, output: () => undefined,
        ...(childOwner === undefined ? {} : { childOwner })
      });
      await started.exited;
      expect(mode(dataDir)).toBe(0o700);
      expect(mode(path.join(root, "bridge"))).toBe(0o700);
      expect(statSync(dataDir).uid).toBe(HOST_UID);
    }
  });

  it.skipIf(process.getuid?.() !== 0)("HOSTDATA-ROOT-CHILD-STARTS-WITHOUT-PRECREATION: as root, a throwaway user's child finds its data directory ready", async (context) => {
    const suffix = Math.random().toString(36).slice(2, 8), user = `omegahd${suffix}`;
    const added = spawnSync("useradd", ["--system", "--user-group", "--no-create-home", user]);
    if (added.error !== undefined || added.status !== 0) { context.skip(); return; }
    const top = path.join("/srv", `omega-hd-${suffix}`);
    try {
      const uid = Number(execFileSync("id", ["-u", user]).toString()), gid = Number(execFileSync("id", ["-g", user]).toString());
      mkdirSync(path.join(top, "agent"), { recursive: true });
      chmodSync(top, 0o755);
      chmodSync(path.join(top, "agent"), 0o755);
      const dataDir = path.join(top, "bridge", "process");
      const script = `const fs=require("fs");const D=${JSON.stringify(dataDir)};fs.mkdirSync(D,{recursive:true,mode:0o700});fs.writeFileSync(D+"/ok",String(process.getuid()))`;
      const started = await (internalStart() as (o: unknown, s: unknown) => Promise<{ exited: Promise<unknown> }>)({
        command: { argv: [process.execPath, "-e", script], cwd: path.join(top, "agent"), env: [] }, root: top, dataDir, environment: {},
        childOwner: { uid, gid }, output: () => undefined
      }, { readStatus: (pid: number | string) => pid === "self" ? "NoNewPrivs:\t1\nCapBnd:\tffffffffffffffff\n" : readFileSync(`/proc/${pid}/status`, "utf8") });
      await started.exited;
      expect(readFileSync(path.join(dataDir, "ok"), "utf8")).toBe(String(uid));
      expect(statSync(dataDir).uid).toBe(uid);
      expect(mode(dataDir)).toBe(0o700);
      expect(statSync(path.join(top, "bridge")).uid).toBe(0);
      expect(mode(path.join(top, "bridge"))).toBe(0o710);
    } finally {
      rmSync(top, { recursive: true, force: true });
      spawnSync("userdel", [user]);
    }
  });
});

// ---- Repair of base-era trees, bounded getent, stricter checks ----
type Exec = (file: string, args: readonly string[], options: Record<string, unknown>) => string;
const prepareWith = (dataDir: string, owner: { uid: number; gid: number }, h: Harness, extra: Record<string, unknown>): void =>
  (proc as unknown as { prepareChildDataDirs: (d: string, o: unknown, io: unknown) => void }).prepareChildDataDirs(dataDir, owner, { ...h.io(), ...extra });
const DIR = { isSymbolicLink: () => false, isDirectory: () => true };
const modes = (...targets: string[]): number[] => targets.map(mode);
/** A host-owned 0700 `.omega` and an empty 0700 `bridge/`: what the base code's recursive mkdir left behind. */
function baseEraTree(h: Harness): { omega: string; bridge: string; dataDir: string } {
  const omega = path.join(h.root, ".omega"), bridge = path.join(omega, "bridge"), dataDir = path.join(bridge, "process");
  mkdirSync(bridge, { recursive: true });
  chmodSync(omega, 0o700);
  chmodSync(bridge, 0o700);
  return { omega, bridge, dataDir };
}

describe("HOSTDATA-REPAIR: a base-era tree is repaired, and only by the rules", () => {
  it("HOSTDATA-REPAIR-HOST-0700-DOTOMEGA-AND-BRIDGE: a host 0700 .omega and an empty bridge/ become 0710 for the child's group and the start proceeds", async () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h), logs: string[] = [];
    prepareWith(dataDir, CHILD, h, { log: (line: string) => logs.push(line) });
    expect(modes(omega, bridge, dataDir)).toEqual([0o710, 0o710, 0o700]);
    expect(h.calls).toEqual([[HOST_UID, CHILD.gid], [HOST_UID, CHILD.gid], [CHILD.uid, CHILD.gid]]);
    expect(logs.filter((line) => line.includes(omega) || line.includes(bridge)).length).toBe(2);
    expect(logs.join("\n")).toMatch(/0700.*0710/);

    const again = harness(), tree = baseEraTree(again), calls: string[] = [];
    again.passwd = [...again.passwd, { name: "c2001", uid: 2001, gid: 2002 }];
    const sentinel = new Error("sentinel-spawn");
    await expect(internalStart()({
      command: { argv: [process.execPath, "-e", "0"], cwd: again.root, env: [] }, root: again.root, dataDir: tree.dataDir, environment: {},
      childOwner: { uid: 2001, gid: 2002 }, output: () => undefined
    }, {
      prepareChildDataDirs: (dir: string, owner: { uid: number; gid: number }) => { calls.push("prep"); prepare(dir, owner, again); },
      spawn: () => { calls.push("spawn"); throw sentinel; }
    })).rejects.toBe(sentinel);
    expect(calls).toEqual(["prep", "spawn"]);
  });

  it("HOSTDATA-REPAIR-SECOND-START-IS-NOOP: after a repair a second start makes no fchown or fchmod call and changes no mode", () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h), chmods: number[] = [];
    const extra = { fchmod: (_descriptor: number, value: number) => { chmods.push(value); } };
    prepareWith(dataDir, CHILD, h, {});
    const before = [h.calls.length, modes(omega, bridge, dataDir)] as const;
    // The data directory is now the child's: present it so, the way the real fstat would after the real chown.
    h.fstatOverrides.set(dataDir, { uid: CHILD.uid, gid: CHILD.gid });
    h.fstatOverrides.set(omega, { gid: CHILD.gid });
    h.fstatOverrides.set(bridge, { gid: CHILD.gid });
    prepareWith(dataDir, CHILD, h, extra);
    expect(h.calls.length).toBe(before[0]);
    expect(chmods).toEqual([]);
    expect(modes(omega, bridge, dataDir)).toEqual(before[1]);
  });

  it("HOSTDATA-NONROOT-HOST-REFUSES-ROOT-ANCESTOR: the host is not root and a root-owned ancestor the child cannot search refuses, modes unchanged", () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h), logs: string[] = [];
    h.lstatOverrides.set(omega, { uid: 0, mode: 0o40700, ...DIR });
    h.fstatOverrides.set(omega, { uid: 0, mode: 0o40700 });
    const before = modes(omega, bridge);
    expect(() => prepareWith(dataDir, CHILD, h, { log: (line: string) => logs.push(line) })).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
    expect(modes(omega, bridge)).toEqual(before);
    expect(logs.join("\n")).toContain(omega);
    expect(() => statSync(dataDir)).toThrow();
  });

  it("HOSTDATA-ROOT-HOST-REPAIRS-ROOT-0700: the host runs as root (uid 0) and a root-owned 0700 data-root parent with an empty bridge/ is repaired to the child's group, 0710, owner staying 0", async () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h);
    const asRoot = { uid: 0, ...DIR };
    for (const target of [omega, bridge]) {
      h.lstatOverrides.set(target, { ...asRoot, gid: 0, mode: 0o40700 });
      h.fstatOverrides.set(target, { uid: 0, gid: 0, mode: 0o40700 });
    }
    h.fstatOverrides.set(dataDir, { uid: 0 });
    h.lstatOverrides.set(h.root, { uid: 0, gid: 0, mode: 0o40755, ...DIR });
    h.passwd = [{ name: "root", uid: 0, gid: 0 }, { name: "omegachild", uid: CHILD.uid, gid: CHILD.gid }];
    h.hostGroups = [0];
    const io = { ...h.io(), current: { uid: 0, gid: 0 } };
    (proc as unknown as { prepareChildDataDirs: (d: string, o: unknown, io: unknown) => void }).prepareChildDataDirs(dataDir, CHILD, io);
    expect(h.calls).toEqual([[0, CHILD.gid], [0, CHILD.gid], [CHILD.uid, CHILD.gid]]);
    expect(modes(omega, bridge)).toEqual([0o710, 0o710]);
    const calls: string[] = [], sentinel = new Error("sentinel-spawn");
    const second = harness(), tree = baseEraTree(second);
    for (const target of [tree.omega, tree.bridge]) { second.lstatOverrides.set(target, { ...asRoot, gid: 0, mode: 0o40700 }); second.fstatOverrides.set(target, { uid: 0, gid: 0, mode: 0o40700 }); }
    second.fstatOverrides.set(tree.dataDir, { uid: 0 });
    second.lstatOverrides.set(second.root, { uid: 0, gid: 0, mode: 0o40755, ...DIR });
    second.passwd = [{ name: "root", uid: 0, gid: 0 }, { name: "c2001", uid: 2001, gid: 2002 }];
    second.hostGroups = [0];
    await expect(internalStart()({
      command: { argv: [process.execPath, "-e", "0"], cwd: second.root, env: [] }, root: second.root, dataDir: tree.dataDir, environment: {},
      childOwner: { uid: 2001, gid: 2002 }, output: () => undefined
    }, {
      prepareChildDataDirs: (dir: string, owner: { uid: number; gid: number }) => { calls.push("prep"); (proc as unknown as { prepareChildDataDirs: (d: string, o: unknown, io: unknown) => void }).prepareChildDataDirs(dir, owner, { ...second.io(), current: { uid: 0, gid: 0 } }); },
      spawn: () => { calls.push("spawn"); throw sentinel; }
    })).rejects.toBe(sentinel);
    expect(calls).toEqual(["prep", "spawn"]);
  });

  it("HOSTDATA-REPAIR-MODE-NOT-0700-REFUSED: a 0750 ancestor refuses and nothing changes", () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h);
    chmodSync(omega, 0o750);
    expect(() => prepareWith(dataDir, CHILD, h, {})).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
    expect(modes(omega, bridge)).toEqual([0o750, 0o700]);
  });

  it("HOSTDATA-REPAIR-FOREIGN-OWNER-REFUSED: a bridge parent owned by neither the host nor root refuses and nothing changes", () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h);
    h.fstatOverrides.set(bridge, { uid: 9999 });
    h.lstatOverrides.set(bridge, { uid: 9999, ...DIR });
    expect(() => prepareWith(dataDir, CHILD, h, {})).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
    expect(modes(omega, bridge)).toEqual([0o700, 0o700]);
  });

  it("HOSTDATA-REPAIR-EXPOSED-SIBLING-REFUSED: an entry with o+r inside the directory to repair refuses, unchanged, and the log line names the entry", () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h), logs: string[] = [];
    writeFileSync(path.join(omega, "notes.txt"), "x");
    chmodSync(path.join(omega, "notes.txt"), 0o644);
    expect(() => prepareWith(dataDir, CHILD, h, { log: (line: string) => logs.push(line) })).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
    expect(modes(omega, bridge)).toEqual([0o700, 0o700]);
    expect(logs.join("\n")).toContain("notes.txt");
    expect(() => prepare(dataDir, CHILD, h)).toThrow(REFUSED);
  });

  it("HOSTDATA-REPAIR-CHILD-GROUP-SIBLING-REFUSED: an entry whose gid is the child's group refuses", () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h);
    writeFileSync(path.join(omega, "grouped"), "x");
    chmodSync(path.join(omega, "grouped"), 0o600);
    h.lstatOverrides.set(path.join(omega, "grouped"), { gid: CHILD.gid, ...DIR, isDirectory: () => false });
    expect(() => prepareWith(dataDir, CHILD, h, {})).toThrow(REFUSED);
    expect(modes(omega, bridge)).toEqual([0o700, 0o700]);
    expect(h.calls).toEqual([]);
  });

  it("HOSTDATA-REPAIR-SYMLINKED-DOTOMEGA-REFUSED: a symlinked .omega refuses with no change", () => {
    const h = harness(), real = path.join(h.root, "real", "bridge");
    mkdirSync(real, { recursive: true });
    symlinkSync(path.join(h.root, "real"), path.join(h.root, ".omega"));
    expect(() => prepareWith(path.join(h.root, ".omega", "bridge", "process"), CHILD, h, {})).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
  });

  it("HOSTDATA-SEARCHABLE-ANCESTOR-NEEDS-NO-REPAIR: an ancestor the child can already search is left alone", () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h);
    chmodSync(omega, 0o711);
    prepareWith(dataDir, CHILD, h, {});
    expect(mode(omega)).toBe(0o711);
    expect(mode(bridge)).toBe(0o710);
  });

  it("HOSTDATA-GROUP-WRITABLE-FOREIGN-GID-ANCESTOR-REFUSED: a g+w ancestor whose group is neither 0 nor the host's refuses (an ACL stand-in)", () => {
    for (const gid of [4242]) {
      const h = harness(), ancestor = path.join(h.root, "a");
      mkdirSync(ancestor);
      h.lstatOverrides.set(ancestor, { gid, mode: 0o40775, ...DIR });
      expect(() => prepare(path.join(ancestor, "data"), CHILD, h)).toThrow(REFUSED);
      expect(h.calls).toEqual([]);
    }
  });

  it("HOSTDATA-CHILD-IDENTITY-VALIDATED: uid 0, the host's uid, and a uid or gid that is not a safe non-negative integer each refuse", () => {
    const bad = [{ uid: 0, gid: CHILD.gid }, { uid: HOST_UID, gid: CHILD.gid }, { uid: Number.NaN, gid: CHILD.gid }, { uid: -5, gid: CHILD.gid },
      { uid: CHILD.uid, gid: 1.5 }, { uid: CHILD.uid, gid: -1 }, { uid: 2 ** 60, gid: CHILD.gid }, { uid: CHILD.uid, gid: Number.POSITIVE_INFINITY }];
    for (const owner of bad) {
      const h = harness();
      expect(() => prepare(path.join(h.root, "bridge", "process"), owner, h), JSON.stringify(owner)).toThrow(REFUSED);
      expect(h.calls).toEqual([]);
      expect(() => statSync(path.join(h.root, "bridge"))).toThrow();
    }
  });
});

describe("HOSTDATA-GETENT: the group and passwd databases are read bounded, once, and fail closed", () => {
  const PASSWD = "root:x:0:0:root:/root:/bin/sh\nhostuser:x:HOST:HG:h:/h:/bin/sh\nomegachild:x:52001:52002:c:/c:/bin/sh\n";
  const fixture = (h: Harness, overrides: Partial<Record<"passwd" | "group", string | Error>> = {}): { calls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }>; exec: Exec } => {
    const calls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const exec: Exec = (file, args, options) => {
      calls.push({ file, args, options });
      const database = args[0] as "passwd" | "group";
      const answer = overrides[database] ?? (database === "passwd" ? PASSWD.replace("HOST", String(HOST_UID)).replace("HG", String(HOST_GID)) : `omegachild:x:52002:omegachild\n`);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { calls, exec };
  };
  const withoutDatabases = (h: Harness, exec: Exec): void => {
    const io = h.io() as Record<string, unknown>;
    delete io.group; delete io.passwd;
    (proc as unknown as { prepareChildDataDirs: (d: string, o: unknown, io: unknown) => void }).prepareChildDataDirs(path.join(h.root, "bridge", "process"), CHILD, { ...io, exec });
  };

  it("HOSTDATA-GETENT-BOUNDED: getent is /usr/bin/getent, with a 5 s timeout, SIGKILL and a 16 MiB buffer", () => {
    const h = harness(), { calls, exec } = fixture(h);
    withoutDatabases(h, exec);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.file).toBe("/usr/bin/getent");
      expect(call.options).toMatchObject({ timeout: 5000, killSignal: "SIGKILL", maxBuffer: 16 << 20, shell: false });
    }
  });

  it("HOSTDATA-GETENT-PASSWD-READ-ONCE: passwd is read once per check", () => {
    const h = harness(), { calls, exec } = fixture(h);
    withoutDatabases(h, exec);
    expect(calls.filter((call) => call.args[0] === "passwd").length).toBe(1);
  });

  it("HOSTDATA-GETENT-TIMEOUT-REFUSES: a getent that hangs past the timeout refuses and leaves the tree untouched", () => {
    const h = harness(), timeout = Object.assign(new Error("spawnSync /usr/bin/getent ETIMEDOUT"), { code: "ETIMEDOUT" });
    const { exec } = fixture(h, { passwd: timeout });
    expect(() => withoutDatabases(h, exec)).toThrow(REFUSED);
    expect(() => statSync(path.join(h.root, "bridge"))).toThrow();
    expect(h.calls).toEqual([]);
  });

  it("HOSTDATA-GETENT-MALFORMED-PASSWD-REFUSES: a passwd line that does not parse refuses instead of being skipped", () => {
    const h = harness();
    const { exec } = fixture(h, { passwd: `${PASSWD.replace("HOST", String(HOST_UID)).replace("HG", String(HOST_GID))}broken-line-without-fields\n` });
    expect(() => withoutDatabases(h, exec)).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
  });

  it("HOSTDATA-GETENT-MALFORMED-GROUP-REFUSES: a group line that does not parse refuses", () => {
    const h = harness();
    const { exec } = fixture(h, { group: "omegachild:x:52002\n" });
    expect(() => withoutDatabases(h, exec)).toThrow(REFUSED);
  });

  it("HOSTDATA-GETENT-GROUP-EXIT-2-MEANS-NO-ENTRY: exit status 2 on group is an absent entry, which passes", () => {
    const h = harness();
    const { exec } = fixture(h, { group: Object.assign(new Error("exit 2"), { status: 2 }) });
    expect(() => withoutDatabases(h, exec)).not.toThrow();
    expect(h.calls.length).toBe(2);
  });

  it("HOSTDATA-GETENT-DEFAULT-PARSERS-ON-FIXTURE-TEXT: the default readers turn the fixture text into the checks' answers", () => {
    const h = harness();
    const { exec } = fixture(h, { group: "omegachild:x:52002:omegachild,intruder\n" });
    expect(() => withoutDatabases(h, exec)).toThrow(REFUSED);
    const ok = harness();
    const good = fixture(ok);
    expect(() => withoutDatabases(ok, good.exec)).not.toThrow();
    expect(ok.calls).toEqual([[HOST_UID, CHILD.gid], [CHILD.uid, CHILD.gid]]);
  });
});

describe("HOSTDATA-SEAM: the test seam is not on the exported start signature", () => {
  it("HOSTDATA-EXPORTED-START-IGNORES-A-SECOND-ARGUMENT: startBridgeProcess takes only its options", async () => {
    const h = harness(), agent = path.join(h.root, "agent");
    mkdirSync(agent);
    const run = proc.startBridgeProcess as unknown as (options: unknown, seams: unknown) => Promise<{ exited: Promise<unknown> }>;
    const started = await run({
      command: { argv: [process.execPath, "-e", "0"], cwd: agent, env: [] }, root: h.root, dataDir: path.join(h.root, "bridge", "process"), environment: {}, output: () => undefined
    }, { spawn: () => { throw new Error("the seam must not be read"); } });
    await started.exited;
    expect(proc.startBridgeProcess.length).toBe(1);
  });
});

// ---- Round 3: the next component, exposure on every start, group exit 2, tests that prove their rule, refusal logs ----
describe.skipIf(process.platform !== "linux")("HOSTDATA-R3: exposure and the real next component", () => {
  it("HOSTDATA-NEXT-COMPONENT-IS-FROM-THE-REAL-PATH: a 0644 file named like the data directory inside .omega, with no bridge/, refuses, names the entry and changes nothing", () => {
    const h = harness(), omega = path.join(h.root, ".omega"), logs: string[] = [];
    mkdirSync(omega, { mode: 0o700 });
    chmodSync(omega, 0o700);
    writeFileSync(path.join(omega, "process"), "x");
    chmodSync(path.join(omega, "process"), 0o644);
    expect(() => prepareWith(path.join(omega, "bridge", "process"), CHILD, h, { log: (line: string) => logs.push(line) })).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
    expect(modes(omega)).toEqual([0o700]);
    expect(logs.join("\n")).toContain(path.join(omega, "process"));
    expect(() => statSync(path.join(omega, "bridge"))).toThrow();
  });

  /** A tree the earlier start repaired: host-owned, group = the child's, 0710 (the fake fchown is mirrored in the fstat and lstat answers). */
  function repairedTree(h: Harness) {
    const tree = baseEraTree(h);
    prepareWith(tree.dataDir, CHILD, h, {});
    for (const target of [tree.omega, tree.bridge]) {
      h.fstatOverrides.set(target, { gid: CHILD.gid });
      h.lstatOverrides.set(target, { gid: CHILD.gid, ...DIR });
    }
    h.fstatOverrides.set(tree.dataDir, { uid: CHILD.uid, gid: CHILD.gid });
    return tree;
  }

  it("HOSTDATA-EXPOSURE-CHECKED-ON-EVERY-START: a 0644 file added to an already repaired .omega, or to bridge/, refuses the next start and names the entry", () => {
    for (const where of ["omega", "bridge"] as const) {
      const h = harness(), tree = repairedTree(h), logs: string[] = [], calls = h.calls.length;
      const leak = path.join(tree[where], "leak.txt");
      writeFileSync(leak, "x");
      chmodSync(leak, 0o644);
      expect(() => prepareWith(tree.dataDir, CHILD, h, { log: (line: string) => logs.push(line) }), where).toThrow(REFUSED);
      expect(h.calls.length, where).toBe(calls);
      expect(logs.join("\n"), where).toContain(leak);
      expect(modes(tree.omega, tree.bridge), where).toEqual([0o710, 0o710]);
    }
  });

  it("HOSTDATA-EXPOSURE-CLEAN-TREE-STARTS-AGAIN: a repaired tree with nothing else in it starts without any change", () => {
    const h = harness(), tree = repairedTree(h), calls = h.calls.length;
    expect(() => prepareWith(tree.dataDir, CHILD, h, {})).not.toThrow();
    expect(h.calls.length).toBe(calls);
  });

  it("HOSTDATA-GETENT-GROUP-EXIT-2-NEEDS-THE-CHILDS-PRIMARY-GID: exit 2 for a gid that is not the child's own primary gid refuses; the child's own passes", () => {
    const passwd = (gid: number) => [{ name: "root", uid: 0, gid: 0 }, { name: "hostuser", uid: HOST_UID, gid: HOST_GID }, { name: "omegachild", uid: CHILD.uid, gid: gid }];
    const logs: string[] = [];
    const strict = harness();
    strict.passwd = passwd(60000);
    strict.group = undefined;
    expect(() => prepareWith(path.join(strict.root, "bridge", "process"), CHILD, strict, { log: (line: string) => logs.push(line) })).toThrow(REFUSED);
    expect(strict.calls).toEqual([]);
    expect(logs.join("\n")).toMatch(/primary group/);
    const own = harness();
    own.passwd = passwd(CHILD.gid);
    own.group = undefined;
    expect(() => prepare(path.join(own.root, "bridge", "process"), CHILD, own)).not.toThrow();
  });
});

describe.skipIf(process.platform !== "linux")("HOSTDATA-R3: each refusal has its own reason in the log", () => {
  const owner = (uid: number, gid: number) => ({ uid, gid });
  const cases: Array<[string, { uid: number; gid: number }, Array<{ name: string; uid: number; gid: number }>, RegExp]> = [
    ["uid 0", owner(0, CHILD.gid), [{ name: "root", uid: 0, gid: CHILD.gid }], /uid is root or the host's: child identity/],
    ["the host's uid", owner(HOST_UID, CHILD.gid), [{ name: "hostuser", uid: HOST_UID, gid: CHILD.gid }], /uid is root or the host's: child identity/],
    ["NaN", owner(Number.NaN, CHILD.gid), [], /not a plain non-negative integer: child identity/],
    ["-5", owner(-5, CHILD.gid), [], /not a plain non-negative integer: child identity/],
    ["2**60", owner(2 ** 60, CHILD.gid), [], /not a plain non-negative integer: child identity/]
  ];
  it.each(cases)("HOSTDATA-IDENTITY-OWN-RULE: %s refuses on the uid rule alone (only that uid holds the child gid)", (_name, who, passwd, reason) => {
    const h = harness(), logs: string[] = [];
    h.passwd = passwd;
    expect(() => prepareWith(path.join(h.root, "bridge", "process"), who, h, { log: (line: string) => logs.push(line) })).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
    expect(logs.join("\n")).toMatch(reason);
  });

  it("HOSTDATA-IDENTITY-SAME-UID-OTHER-GID-THROUGH-START: a child with the host's uid and another gid is refused by the start function", async () => {
    const h = harness(), agent = path.join(h.root, "agent");
    mkdirSync(agent);
    await expect(internalStart()({
      command: { argv: [process.execPath, "-e", "0"], cwd: agent, env: [] }, root: h.root, dataDir: path.join(h.root, "bridge", "process"), environment: {},
      childOwner: { uid: HOST_UID, gid: HOST_GID + 7 }, output: () => undefined
    }, { prepareChildDataDirs: (dir: string, who: { uid: number; gid: number }) => prepareWith(dir, who, h, { passwd: () => [{ name: "hostuser", uid: HOST_UID, gid: HOST_GID + 7 }] }) })).rejects.toThrow(REFUSED);
    expect(h.calls).toEqual([]);
  });

  it("HOSTDATA-PARTIAL-FAILURE-GAINS-NO-ACCESS: an fchmod that throws on its 2nd call leaves no group or other access to anything new, and a clean second prepare reaches the final state", () => {
    const h = harness(), { omega, bridge, dataDir } = baseEraTree(h);
    let count = 0;
    const flaky = (descriptor: number, value: number) => { count += 1; if (count === 2) throw new Error("fchmod failed"); fchmodSync(descriptor, value); };
    expect(() => prepareWith(dataDir, CHILD, h, { fchmod: flaky })).toThrow(REFUSED);
    for (const target of [omega, bridge]) expect(mode(target) & 0o066, target).toBe(0);
    expect(() => statSync(dataDir)).toThrow();
    h.fstatOverrides.set(omega, { gid: CHILD.gid });
    h.lstatOverrides.set(omega, { gid: CHILD.gid, ...DIR });
    prepareWith(dataDir, CHILD, h, {});
    expect(modes(omega, bridge, dataDir)).toEqual([0o710, 0o710, 0o700]);
  });

  it("HOSTDATA-WALK-USES-O-NOFOLLOW: an lstat that shows a plain directory for a .omega that is a symlink still refuses (ELOOP or ENOTDIR), with no chown or chmod, and logs the error", () => {
    const h = harness(), real = path.join(h.root, "real"), omega = path.join(h.root, ".omega"), logs: string[] = [], chmods: number[] = [];
    mkdirSync(path.join(real, "bridge"), { recursive: true });
    symlinkSync(real, omega);
    h.lstatOverrides.set(omega, { ...DIR });
    expect(() => prepareWith(path.join(omega, "bridge", "process"), CHILD, h, { log: (line: string) => logs.push(line), fchmod: (_d: number, v: number) => { chmods.push(v); } })).toThrow(REFUSED);
    expect(h.calls).toEqual([]);
    expect(chmods).toEqual([]);
    expect(logs.join("\n")).toMatch(/ELOOP|ENOTDIR/); // the kernel refuses a symlink opened with O_NOFOLLOW|O_DIRECTORY with one of these
  });

  it("HOSTDATA-LSTAT-ERROR-IS-LOGGED: an lstat that fails with something other than ENOENT refuses and logs the code", () => {
    const h = harness(), logs: string[] = [];
    const lstat = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
    expect(() => prepareWith(path.join(h.root, "bridge", "process"), CHILD, h, { lstat, log: (line: string) => logs.push(line) })).toThrow(REFUSED);
    expect(logs.join("\n")).toContain("EACCES");
  });
});

describe("HOSTDATA-SIBLINGS: a bridge's and a Python auth worker's data directories live side by side", () => {
  const sibling = (h: Harness, name: string, override: Record<string, unknown>): string => {
    const dir = path.join(h.root, "bridge", name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(path.join(h.root, "bridge"), 0o700);
    h.lstatOverrides.set(dir, { ...override, isSymbolicLink: () => false, isDirectory: () => true });
    return dir;
  };
  const own = { uid: CHILD.uid, gid: CHILD.gid, mode: 0o40700 };
  it("HOSTDATA-SIBLING-OWN-DIR-ALLOWED: the child's own 0700 `process` directory does not stop the auth worker's directory, and the reverse", () => {
    for (const [existing, wanted] of [["process", "auth-python"], ["auth-python", "process"]] as const) {
      const h = harness();
      sibling(h, existing, own);
      prepare(path.join(h.root, "bridge", wanted), CHILD, h);
      expect(mode(path.join(h.root, "bridge", wanted))).toBe(0o700);
    }
  });
  it("SIBLING-EXEMPTION-BRIDGE-DIR-ONLY: an `auth-python` or `process` directory outside `bridge/` is not exempted, even when it is the child's own 0700", () => {
    for (const name of ["auth-python", "process"]) {
      const h = harness(), omega = path.join(h.root, ".omega"), bridge = path.join(omega, "bridge");
      mkdirSync(bridge, { recursive: true, mode: 0o700 });
      const stray = path.join(omega, name);
      mkdirSync(stray, { mode: 0o700 });
      h.lstatOverrides.set(stray, { ...own, isSymbolicLink: () => false, isDirectory: () => true });
      expect(() => prepare(path.join(bridge, "process"), CHILD, h), name).toThrow(REFUSED);
    }
  });
  it("HOSTDATA-SIBLING-ONLY-THE-CHILDS-OWN-0700: another name, a wider mode, or another owner in the child's group still refuses", () => {
    for (const [name, override] of [["other", own], ["process", { ...own, mode: 0o40750 }], ["process", { ...own, uid: HOST_UID }], ["auth-python", { ...own, mode: 0o40705 }]] as const) {
      const h = harness();
      sibling(h, name, override);
      expect(() => prepare(path.join(h.root, "bridge", name === "process" ? "auth-python" : "process"), CHILD, h), `${name} ${JSON.stringify(override)}`).toThrow(REFUSED);
    }
  });
});
