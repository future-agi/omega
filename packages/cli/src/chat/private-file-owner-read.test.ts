import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { getMcpSecret, mcpSecretsPath, setMcpSecret } from "./mcp-secrets.js";
import { getMcpToken, mcpTokenStorePath, setMcpToken } from "./mcp-token-store.js";
import { PrivateFileUnsafePathError, writePrivateFileAtomic } from "./private-file-write.js";

const realPlatform = process.platform;
const probe = vi.hoisted(() => ({
  active: false, foreignPaths: new Set<string>(), foreignDirectoryFd: false,
  foreignTemp: false, uidHits: 0, tempCreates: 0, writes: 0, repairs: 0,
  consumed: false, needle: "", readFile: "", descriptorReads: 0,
  safeReadOpens: 0, checkedReadFds: 0, fifoGuards: 0,
  fds: new Map<number, { file: string; flags: number }>()
}));

// Same node:fs import-boundary fault seam as step 1. It can only report a
// foreign uid or throw a failure, never grant access or implement a reader.
// The FIFO guard makes a broken synchronous/path reader fail instead of hanging
// the entire worker. Real O_NONBLOCK descriptor opens still reach the real FIFO.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const foreignUid = (): number => process.getuid!() + 1;
  const failure = (): Error => Object.assign(new Error("Injected filesystem failure."), { code: "EAGAIN" });
  const fifo = (file: unknown): boolean => {
    if (typeof file !== "string") return false;
    try { return actual.lstatSync(file).isFIFO(); } catch { return false; }
  };
  const wrap = <T extends (...args: never[]) => unknown>(name: string, operation: T): T =>
    new Proxy(operation, {
      apply(target, receiver, args) {
        if (!probe.active) return Reflect.apply(target, receiver, args);
        const first = args[0];
        const opened = typeof first === "number" ? probe.fds.get(first) : undefined;
        if (name === "openSync") {
          const flags = args[1];
          if (typeof flags === "number" && (flags & actual.constants.O_CREAT) !== 0) probe.tempCreates += 1;
          if (fifo(first) && (typeof flags !== "number" || (flags & actual.constants.O_NONBLOCK) === 0)) {
            probe.fifoGuards += 1;
            throw failure();
          }
        }
        if (name === "readFileSync" && fifo(typeof first === "number" ? opened?.file : first)) {
          probe.fifoGuards += 1;
          throw failure();
        }
        if (name === "writeFileSync" || name === "writeSync" || name === "renameSync") probe.writes += 1;
        if (["chmodSync", "fchmodSync", "chownSync", "fchownSync"].includes(name)) probe.repairs += 1;
        if (name === "fstatSync" && probe.foreignTemp && opened &&
            (opened.flags & actual.constants.O_CREAT) !== 0 && process.getuid!() === 0) {
          const info = actual.fstatSync(first);
          actual.fchownSync(first, foreignUid(), info.gid);
        }
        const result = Reflect.apply(target, receiver, args);
        if (name === "openSync" && typeof result === "number" && typeof first === "string") {
          const flags = args[1];
          if (typeof flags === "number") {
            probe.fds.set(result, { file: first, flags });
            if (first === probe.readFile && (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR)) === 0 &&
                (flags & actual.constants.O_NOFOLLOW) !== 0 && (flags & actual.constants.O_NONBLOCK) !== 0) {
              probe.safeReadOpens += 1;
            }
          }
        }
        if (name === "closeSync" && typeof first === "number") probe.fds.delete(first);
        if (name === "readFileSync") {
          if (typeof first === "number" && opened?.file === probe.readFile) probe.descriptorReads += 1;
          if ((typeof result === "string" || Buffer.isBuffer(result)) && result.includes(probe.needle)) probe.consumed = true;
        }
        if (name === "statSync" || name === "lstatSync" || name === "fstatSync") {
          const info = result as fs.Stats;
          if (name === "fstatSync" && opened?.file === probe.readFile) probe.checkedReadFds += 1;
          const selected = (typeof first === "string" && probe.foreignPaths.has(first)) ||
            (opened !== undefined && probe.foreignPaths.has(opened.file)) ||
            (name === "fstatSync" && probe.foreignDirectoryFd && info.isDirectory()) ||
            (name === "fstatSync" && probe.foreignTemp && opened !== undefined &&
              (opened.flags & actual.constants.O_CREAT) !== 0);
          if (selected) {
            probe.uidHits += 1;
            return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: foreignUid() });
          }
        }
        return result;
      }
    });
  return {
    ...actual,
    openSync: wrap("openSync", actual.openSync), closeSync: wrap("closeSync", actual.closeSync),
    lstatSync: wrap("lstatSync", actual.lstatSync), statSync: wrap("statSync", actual.statSync),
    fstatSync: wrap("fstatSync", actual.fstatSync), readFileSync: wrap("readFileSync", actual.readFileSync),
    writeFileSync: wrap("writeFileSync", actual.writeFileSync), writeSync: wrap("writeSync", actual.writeSync),
    renameSync: wrap("renameSync", actual.renameSync), chmodSync: wrap("chmodSync", actual.chmodSync),
    fchmodSync: wrap("fchmodSync", actual.fchmodSync), chownSync: wrap("chownSync", actual.chownSync),
    fchownSync: wrap("fchownSync", actual.fchownSync)
  };
});

function attempt<T>(operation: () => T): { value?: T; error?: unknown } {
  probe.active = true;
  try { return { value: operation() }; } catch (error) { return { error }; }
  finally { probe.active = false; }
}

function foreignOwner(file: string): void {
  // Never require privilege escalation. Root uses real fixture ownership; other
  // users inject only foreign uid metadata at the already-established fs seam.
  if (process.getuid!() === 0) fs.chownSync(file, process.getuid!() + 1, fs.statSync(file).gid);
  else probe.foreignPaths.add(file);
}

function snapshot(directory: string): string {
  const visit = (file: string): unknown => {
    const info = fs.lstatSync(file);
    return {
      dev: info.dev, ino: info.ino, mode: info.mode, uid: info.uid, nlink: info.nlink,
      content: info.isFile() ? fs.readFileSync(file).toString("base64") : undefined,
      link: info.isSymbolicLink() ? fs.readlinkSync(file) : undefined,
      children: info.isDirectory() ? fs.readdirSync(file).sort().map((name) => [name, visit(path.join(file, name))]) : undefined
    };
  };
  return JSON.stringify(visit(directory));
}

function hasNeedle(directory: string, needle: string): boolean {
  return fs.readdirSync(directory).some((name) => {
    const file = path.join(directory, name);
    const info = fs.lstatSync(file);
    return info.isDirectory() ? hasNeedle(file, needle) : info.isFile() && fs.readFileSync(file, "utf8").includes(needle);
  });
}

const stores = [
  {
    id: "S", file: mcpSecretsPath,
    read: (key: string, env: NodeJS.ProcessEnv) => getMcpSecret(key, env),
    save: (key: string, value: string, env: NodeJS.ProcessEnv) => setMcpSecret(key, value, env),
    bytes: (key: string, value: string) => JSON.stringify({ [key]: value })
  },
  {
    id: "T", file: mcpTokenStorePath,
    read: (key: string, env: NodeJS.ProcessEnv) => getMcpToken(key, env)?.accessToken.reveal(),
    save: (key: string, value: string, env: NodeJS.ProcessEnv) => setMcpToken({
      server: key, accessToken: new RedactedSecret(value, "case-value"),
      tokenUrl: "http://127.0.0.1/token", clientId: "case-client",
      updatedAt: new Date(0).toISOString(), source: "login"
    }, env),
    bytes: (key: string, value: string) => JSON.stringify({ protocol: "omega-mcp-tokens/v1", servers: [{
      server: key, accessToken: value, tokenUrl: "http://127.0.0.1/token", clientId: "case-client",
      updatedAt: new Date(0).toISOString(), source: "login"
    }] })
  }
] as const;

// IDs, not fixture values, are the only case names or diagnostic payloads.
const shapes = ["symlink", "group", "other", "fifo", "directory", "owner", "parent-mode", "parent-link", "parent-owner"] as const;
type Shape = typeof shapes[number];

describe.skipIf(realPlatform === "win32")("O", () => {
  let root: string;
  let needle: string;
  let next: string;
  let key: string;
  beforeAll(() => {
    // Names-only runtime evidence for the step record; no uid, path or value.
    console.info(process.getuid!() === 0 ? "O-ENV ROOT_CHOWN" : "O-ENV UID_FAULT");
  });
  beforeEach(() => {
    Object.assign(probe, { active: false, foreignDirectoryFd: false, foreignTemp: false,
      uidHits: 0, tempCreates: 0, writes: 0, repairs: 0, consumed: false,
      readFile: "", descriptorReads: 0, safeReadOpens: 0, checkedReadFds: 0, fifoGuards: 0 });
    probe.foreignPaths.clear();
    probe.fds.clear();
    try {
      root = fs.mkdtempSync(path.join(tmpdir(), "omega-owner-read-"));
      fs.chmodSync(root, 0o700);
      needle = ["fixture", randomUUID(), randomUUID()].join("-");
      next = ["replacement", randomUUID(), randomUUID()].join("-");
      key = ["case", randomUUID()].join("-");
      probe.needle = needle;
    } catch { throw new Error("O-SETUP: fixture setup failed"); }
  });
  afterEach(() => {
    probe.active = false;
    probe.foreignPaths.clear();
    probe.fds.clear();
    probe.needle = "";
    try { if (root) fs.rmSync(root, { recursive: true, force: true }); }
    catch { throw new Error("O-CLEANUP: fixture cleanup failed"); }
  });

  const privateHome = (): string => {
    const home = path.join(root, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    return home;
  };
  const typed = (error: unknown): boolean => error instanceof PrivateFileUnsafePathError &&
    error.code === "PRIVATE_FILE_UNSAFE_PATH";
  const valueFree = (error: unknown, file: string): boolean => error instanceof Error &&
    error.message === new PrivateFileUnsafePathError().message &&
    [root, file, path.basename(file), key, needle, next].every((value) => !String(error).includes(value));

  for (const descriptorOnly of [false, true]) {
    it(descriptorOnly ? "O-1-2" : "O-1-1", () => {
      const home = privateHome();
      if (descriptorOnly) probe.foreignDirectoryFd = true;
      else foreignOwner(home);
      const file = path.join(home, "case.json");
      const before = snapshot(root);
      const result = attempt(() => writePrivateFileAtomic(file, needle));
      expect.soft(typed(result.error), "O-1: typed refusal").toBe(true);
      expect.soft(valueFree(result.error, file), "O-1: value-free refusal").toBe(true);
      expect.soft(probe.tempCreates === 0, "O-1: no temporary creation attempted").toBe(true);
      expect.soft(probe.writes === 0, "O-1: no write attempted").toBe(true);
      expect.soft(probe.repairs === 0, "O-1: no permission repair attempted").toBe(true);
      expect.soft(snapshot(root) === before, "O-1: fixture unchanged").toBe(true);
      expect.soft(!hasNeedle(root, needle), "O-1: no retained secret bytes").toBe(true);
    });
  }

  it("O-2", () => {
    const home = privateHome();
    const file = path.join(home, "case.json");
    probe.foreignTemp = true;
    const result = attempt(() => writePrivateFileAtomic(file, needle));
    expect.soft(probe.uidHits > 0, "O-2: foreign temporary descriptor exercised").toBe(true);
    expect.soft(typed(result.error), "O-2: typed refusal").toBe(true);
    expect.soft(valueFree(result.error, file), "O-2: value-free refusal").toBe(true);
    expect.soft(probe.writes === 0, "O-2: no secret write attempted").toBe(true);
    expect.soft(!hasNeedle(root, needle), "O-2: no retained secret bytes").toBe(true);
    expect.soft(!fs.existsSync(file), "O-2: final file absent").toBe(true);
    expect.soft(fs.readdirSync(home).length === 0, "O-2: staging cleaned").toBe(true);
  });

  function fixture(store: typeof stores[number], shape: Shape): { env: NodeJS.ProcessEnv; file: string } {
    const home = privateHome();
    const env = { OMEGA_HOME: home };
    const file = store.file(env);
    const bytes = store.bytes(key, needle);
    if (shape === "symlink") {
      const target = path.join(root, "target");
      fs.writeFileSync(target, bytes, { mode: 0o600 });
      fs.symlinkSync(target, file);
    } else if (shape === "fifo") {
      const made = spawnSync("mkfifo", [file], { stdio: "ignore", timeout: 5_000 });
      expect(made.status === 0, "O-SETUP: FIFO created").toBe(true);
      fs.chmodSync(file, 0o600);
    } else if (shape === "directory") {
      fs.mkdirSync(file, { mode: 0o700 });
      fs.writeFileSync(path.join(file, "payload"), bytes, { mode: 0o600 });
    } else {
      fs.writeFileSync(file, bytes, { mode: 0o600 });
      if (shape === "group") fs.chmodSync(file, 0o640);
      if (shape === "other") fs.chmodSync(file, 0o604);
      if (shape === "owner") foreignOwner(file);
      if (shape === "parent-mode") fs.chmodSync(home, 0o750);
      if (shape === "parent-owner") foreignOwner(home);
      if (shape === "parent-link") {
        const moved = path.join(root, "real-home");
        fs.renameSync(home, moved);
        fs.symlinkSync(moved, home);
      }
    }
    return { env, file };
  }

  for (const store of stores) {
    for (const [index, shape] of shapes.entries()) {
      for (const merge of [false, true]) {
        it(`O-${merge ? "4" : "3"}-${store.id}-${index + 1}`, () => {
          const { env, file } = fixture(store, shape);
          const before = snapshot(root);
          probe.readFile = file;
          const result = attempt(() => merge ? store.save(key, next, env) : store.read(key, env));
          if (store.id === "S" && shape === "parent-mode") {
            // Owner flow 1109 #2 + SW-S-E1 (MAIN-RULING-MCP-SECRET-DIR-SW-S-E1-r1): owned loose home is made 0700, then used.
            const home = path.dirname(file);
            expect.soft(result.error === undefined, "O-3/4-PM: owned loose home operation succeeds").toBe(true);
            expect.soft((fs.statSync(home).mode & 0o7777) === 0o700, "O-3/4-PM: home tightened to 0700").toBe(true);
            expect.soft((fs.statSync(file).mode & 0o7777) === 0o600, "O-3/4-PM: stored file stays owner-only").toBe(true);
            expect.soft(fs.readdirSync(home).join("/") === path.basename(file), "O-3/4-PM: no stray temporary file").toBe(true);
            if (merge) {
              expect.soft(fs.readFileSync(file, "utf8").includes(next), "O-4-PM: new bytes in the stored file").toBe(true);
              const loaded = attempt(() => store.read(key, env));
              expect.soft(loaded.error === undefined && loaded.value === next, "O-4-PM: saved value reads back").toBe(true);
            } else {
              expect.soft(result.value === needle, "O-3-PM: read returns the stored value").toBe(true);
              expect.soft(probe.writes === 0 && probe.tempCreates === 0, "O-3-PM: read stays read-only").toBe(true);
              expect.soft(!hasNeedle(root, next), "O-3-PM: no replacement bytes").toBe(true);
            }
            return;
          }
          expect.soft(typed(result.error), "O-3/4: typed refusal").toBe(true);
          expect.soft(valueFree(result.error, file), "O-3/4: value-free refusal").toBe(true);
          expect.soft(result.value === undefined, "O-3/4: no unsafe value returned").toBe(true);
          expect.soft(!probe.consumed, "O-3/4: unsafe bytes never consumed").toBe(true);
          expect.soft(probe.writes === 0, "O-3/4: no write attempted").toBe(true);
          expect.soft(probe.repairs === 0, "O-3/4: no permission repair attempted").toBe(true);
          expect.soft(probe.tempCreates === 0, "O-3/4: no temporary creation attempted").toBe(true);
          expect.soft(snapshot(root) === before, "O-3/4: bytes metadata and namespace unchanged").toBe(true);
          expect.soft(!hasNeedle(root, next), "O-3/4: no replacement bytes retained").toBe(true);
        });
      }
    }

    // A safe file still has to be consumed through the verified descriptor, not
    // checked with stat and subsequently reopened by pathname (TOCTOU).
    for (const merge of [false, true]) {
      it(`O-${merge ? "4" : "3"}-${store.id}-10`, () => {
        const home = privateHome();
        const env = { OMEGA_HOME: home };
        const file = store.file(env);
        fs.writeFileSync(file, store.bytes(key, needle), { mode: 0o600 });
        probe.readFile = file;
        const result = attempt(() => merge ? store.save(key, next, env) : store.read(key, env));
        expect.soft(result.error === undefined, "O-3/4: safe operation succeeds").toBe(true);
        expect.soft(probe.safeReadOpens === 1, "O-3/4: no-follow nonblocking read-only open").toBe(true);
        expect.soft(probe.checkedReadFds > 0, "O-3/4: opened read descriptor checked").toBe(true);
        expect.soft(probe.descriptorReads === 1, "O-3/4: bytes read through descriptor").toBe(true);
      });
    }

    it(`O-5-${store.id}-1`, () => {
      const env = { OMEGA_HOME: path.join(root, "absent") };
      const empty = attempt(() => store.read(key, env));
      expect.soft(empty.error === undefined && empty.value === undefined, "O-5: missing store is empty").toBe(true);
      expect.soft(!fs.existsSync(env.OMEGA_HOME), "O-5: missing read creates nothing").toBe(true);
      const saved = attempt(() => store.save(key, needle, env));
      expect.soft(saved.error === undefined, "O-5: first save succeeds").toBe(true);
      const loaded = attempt(() => store.read(key, env));
      expect.soft(loaded.error === undefined && loaded.value === needle, "O-5: first save round-trips").toBe(true);
      const file = store.file(env);
      const privateState = attempt(() => (fs.statSync(file).mode & 0o7777) === 0o600 &&
        fs.statSync(file).uid === process.getuid!() && (fs.statSync(env.OMEGA_HOME).mode & 0o7777) === 0o700 &&
        fs.statSync(env.OMEGA_HOME).uid === process.getuid!());
      expect.soft(privateState.value === true, "O-5: first save is private and owned").toBe(true);
    });

    it(`O-5-${store.id}-2`, () => {
      const home = privateHome();
      const env = { OMEGA_HOME: home };
      const file = store.file(env);
      fs.writeFileSync(file, store.bytes(key, needle), { mode: 0o600 });
      const before = snapshot(root);
      const read = attempt(() => store.read(key, env));
      expect.soft(read.error === undefined && read.value === needle, "O-5: safe existing store reads").toBe(true);
      expect.soft(snapshot(root) === before, "O-5: safe read does not modify store").toBe(true);
      const otherKey = ["second", randomUUID()].join("-");
      const saved = attempt(() => store.save(otherKey, next, env));
      expect.soft(saved.error === undefined, "O-5: safe merge succeeds").toBe(true);
      const original = attempt(() => store.read(key, env));
      const added = attempt(() => store.read(otherKey, env));
      expect.soft(original.error === undefined && original.value === needle, "O-5: merge preserves original").toBe(true);
      expect.soft(added.error === undefined && added.value === next, "O-5: merged entry round-trips").toBe(true);
    });
  }
});
