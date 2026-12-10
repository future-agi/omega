import { createHash } from "node:crypto";
import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ControlDecoder, encodeControl, prepareDevObservation, type ObservationIO, type ObservationFile, type ObservationMetadata, type ObservationOptions } from "./dev-observation.js";

const attemptId = "a".repeat(64), observerSha256 = "b".repeat(64), channelId = "c".repeat(64);
const boot = "12345678-1234-1234-1234-123456789abc";
const executable = Buffer.from("independent executable fixture bytes");
const digest = createHash("sha256").update(executable).digest("hex");
const tuple = { socketPath: "/custody/operator/control.sock", operatorPid: 20, attemptId, observerSha256 };
const identity = (role: string, pid: number, ppid: number, generation = 0) => ({ role, pid, ppid, generation, osBirth: `${boot}:123`, executableSha256: digest });
const request = (generation = 1) => ({ attemptId, channelId, generation, observerSha256, executableSha256: digest, operatorIdentity: identity("operator", 20, 2) });
const bound = (r = request()) => ({ schema: "j06-operator-control/v1", kind: "BOUND", attemptId: r.attemptId, channelId: r.channelId, generation: r.generation, identity: identity("worker", 30, 10, r.generation), operatorIdentity: r.operatorIdentity, observerSha256 });
function raw(text: string | Buffer): Buffer { const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text); const header = Buffer.alloc(4); header.writeUInt32BE(bytes.length); return Buffer.concat([header, bytes]); }
function child(autoClose = true): ChildProcess {
  const value = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
  Object.assign(value, { pid: 30, exitCode: null, signalCode: null, killed: false,
    kill: vi.fn(() => {
      Object.assign(value, { killed: true });
      if (autoClose) queueMicrotask(() => { Object.assign(value, { signalCode: "SIGKILL" }); value.emit("exit", null, "SIGKILL"); value.emit("close", null, "SIGKILL"); });
      return true;
    })
  });
  for (const field of ["stdout", "stderr", "stdio"]) Object.defineProperty(value, field, { get() { throw new Error("forbidden-worker-read"); } });
  return value as unknown as ChildProcess;
}
function metadata(kind: "dir" | "socket" | "file", overrides: Partial<ObservationMetadata> = {}): ObservationMetadata {
  return { dev: 1, ino: kind === "dir" ? 7 : 8, uid: 1000, mode: kind === "dir" ? 0o40700 : kind === "socket" ? 0o140600 : 0o100500, nlink: 1, size: executable.length, mtimeMs: 1, ctimeMs: 1,
    isDirectory: () => kind === "dir", isSocket: () => kind === "socket", isFile: () => kind === "file", isSymbolicLink: () => false, ...overrides };
}
class Peer extends Duplex {
  readonly sent: Buffer[] = [];
  addressUsed = "";
  reply: ((hello: Record<string, unknown>) => Buffer | undefined) = (hello) => {
    const b = bound(hello.request as ReturnType<typeof request>); b.identity.pid = Number(hello.childPid);
    b.identity.osBirth = `${boot}:${122 + b.generation}`; return encodeControl(b);
  };
  beforeConnect: () => void = () => undefined;
  constructor() { super({ allowHalfOpen: true }); }
  connect(address: string): this { this.addressUsed = address; queueMicrotask(() => { this.beforeConnect(); this.emit("connect"); }); return this; }
  _read(): void {}
  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.sent.push(Buffer.from(chunk));
    const hello = new ControlDecoder().push(chunk) as Record<string, unknown>;
    const reply = this.reply(hello); callback();
    if (reply !== undefined) queueMicrotask(() => this.push(reply));
  }
  _final(callback: () => void): void { this.push(null); callback(); }
}
function fixture() {
  const sockets: Peer[] = [], opened: { path: string; flags: number; closed: boolean }[] = [];
  const meta = new Map<string, ObservationMetadata>();
  const text = new Map<string, Buffer>();
  meta.set("/", metadata("dir", { uid: 0, mode: 0o40755 }));
  meta.set("/proc", metadata("dir", { uid: 0, mode: 0o40555 }));
  meta.set("/project", metadata("dir"));
  meta.set("/workspace", metadata("dir"));
  text.set("/proc/self/exe", executable);
  meta.set("/proc/self/exe", metadata("file", { ino: 110 }));
  meta.set("/custody", metadata("dir", { uid: 0, mode: 0o40755 }));
  meta.set("/custody/operator", metadata("dir"));
  meta.set(tuple.socketPath, metadata("socket"));
  text.set("/proc/sys/kernel/random/boot_id", Buffer.from(boot + "\n"));
  for (const pid of [10, 20]) {
    // stat fields after comm: state, ppid, ... starttime at index 19.
    const fields = ["S", "2", ...Array.from({ length: 17 }, () => "0"), "123", "0", "0"];
    text.set(`/proc/${pid}/stat`, Buffer.from(`${pid} (name with ) paren) ${fields.join(" ")}\n`));
    text.set(`/proc/${pid}/status`, Buffer.from(`Name:\tfixture\nState:\tS (sleeping)\nPid:\t${pid}\nPPid:\t2\nUid:\t1000\t1000\t1000\t1000\n`));
    text.set(`/proc/${pid}/exe`, executable);
    meta.set(`/proc/${pid}`, metadata("dir", { ino: pid }));
    meta.set(`/proc/${pid}/exe`, metadata("file", { ino: pid + 100 }));
  }
  let customize = (_s: Peer) => undefined;
  const io: ObservationIO = {
    platform: "linux", pid: 10, ppid: 2, uid: 1000, cwd: "/workspace", now: () => performance.now(), setExitCode: (code) => { process.exitCode = code; }, procType: async () => 0x9fa0,
    lstat: async (p) => { const m = meta.get(p); if (m !== undefined) return m; throw Object.assign(new Error("private filesystem text"), { code: "ENOENT" }); },
    open: async (p, flags) => {
      const rec = { path: p, flags, closed: false }; opened.push(rec);
      const initial = meta.get(p) ?? metadata("file");
      const bytes = text.get(p) ?? Buffer.alloc(0);
      const file: ObservationFile = { fd: opened.length + 40, stat: async () => initial,
        read: async (buffer, offset, length, position) => { const n = Math.min(length, Math.max(0, bytes.length - position)); bytes.copy(buffer, offset, position, position + n); return { bytesRead: n }; },
        close: async () => { rec.closed = true; }
      }; return file;
    },
    socket: () => { const s = new Peer(); customize(s); sockets.push(s); return s as unknown as Socket; }
  };
  return { io, sockets, opened, meta, text, configure: (fn: (s: Peer) => undefined) => { customize = fn; } };
}
const make = async (f = fixture()) => ({ f, session: await prepareDevObservation(tuple, "/project", f.io) });
function returned(kind: string, sequence: number, ordinal: number, r = request()): Parameters<ObservationOptions["onObservation"]>[0] {
  return { schema: "j06-carrier/v1", kind: "OBSERVATION_RETURN", attemptId, channelId: r.channelId, identity: r.operatorIdentity, sequence: sequence * 2,
    payload: { sourceChannelId: r.channelId, sourceSequence: sequence, custodyOrdinal: ordinal, observationKind: kind,
      observation: kind === "START" ? { observerSha256, beforeUserConfigImport: true } : { lastDataSequence: 1 } } };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); process.exitCode = 0; });

describe("operator control and custody", () => {
  it("observation-nonlinux-refuses-before-fork", async () => {
    const f = fixture(); const open = vi.spyOn(f.io, "open"), socket = vi.spyOn(f.io, "socket");
    await expect(prepareDevObservation(tuple, "/project", { ...f.io, platform: "darwin" })).rejects.toThrow(/^OBS_PLATFORM_REFUSED$/);
    expect(open).not.toHaveBeenCalled(); expect(socket).not.toHaveBeenCalled();
    const { session } = await make(f); expect(session.options.executableSha256).toBe(digest); await session.close();
  });

  it("observation-control-schema-refusals", () => {
    const hello = { schema: "j06-operator-control/v1", kind: "HELLO", serverIdentity: identity("server", 10, 2), childPid: 30, request: request() };
    const refused = { schema: "j06-operator-control/v1", kind: "REFUSED", attemptId, channelId, generation: 1, code: "OBS_CUSTODY_REFUSED" };
    for (const value of [hello, bound(), refused, { ...refused, attemptId: null, channelId: null, generation: null }]) {
      const bytes = encodeControl(value);
      for (let split = 0; split <= bytes.length; split++) {
        const d = new ControlDecoder(); const first = d.push(bytes.subarray(0, split)); const last = split === bytes.length ? first : d.push(bytes.subarray(split));
        expect(last).toEqual(value); expect(() => d.finish()).not.toThrow();
      }
    }
    const valid = JSON.stringify(bound());
    const invalid = [
      valid.replace('"generation":1', '"generation":1e0'), valid.replace('"generation":1', '"generation":1.0'),
      valid.replace('"generation":1', '"generation":9007199254740993'), valid.replace('"generation":1', '"generation":-0'),
      valid.replace('"generation":1', '"generation":01'), valid.replace('"generation":1', '"generation":1.00000000000000000001'),
      valid.replace('"generation":1', '"generation":-1'), valid.replace('"generation":1', '"generation":NaN'),
      valid.replace('"kind":"BOUND"', '"kind":"BOUND","\\u006bind":"BOUND"'),
      valid.replace('"kind":"BOUND"', '"kind":"BOUND","extra":0'), valid.replace('"kind":"BOUND",', ''),
      valid.replace('"kind":"BOUND"', '"kind":"\\ud800"'), '﻿' + valid, valid + '{}', '[]',
      '{"x":{"x":{"x":{"x":{"x":0}}}}}', valid.replace('"identity":{', '"identity":['),
      JSON.stringify({ ...bound(), identity: [] }), JSON.stringify({ ...refused, attemptId: null }),
      JSON.stringify({ ...refused, code: "private operator message" }), JSON.stringify({ ...bound(), schema: "j06-carrier/v1" })
    ];
    for (const text of invalid) expect(() => new ControlDecoder().push(raw(text))).toThrow(/^OBS_CONTROL_SCHEMA$/);
    expect(() => new ControlDecoder().push(raw(Buffer.from([0xc0, 0xaf])))).toThrow("OBS_CONTROL_SCHEMA");
    for (const n of [0, 8193, 0xffffffff]) { const h = Buffer.alloc(4); h.writeUInt32BE(n); expect(() => new ControlDecoder().push(h)).toThrow("OBS_CONTROL_SCHEMA"); }
    const bytes = encodeControl(bound());
    for (let n = 0; n < bytes.length; n++) { const d = new ControlDecoder(); d.push(bytes.subarray(0, n)); expect(() => d.finish()).toThrow("OBS_CONTROL_EOF"); }
    expect(() => new ControlDecoder().push(Buffer.concat([bytes, bytes]))).toThrow("OBS_CONTROL_SCHEMA");
    const done = new ControlDecoder(); done.push(bytes); expect(() => done.push(bytes)).toThrow("OBS_CONTROL_SCHEMA");
    expect(new ControlDecoder().push(raw(' \n' + valid.replace('"kind"', '"\\u006bind"') + '\t'))).toEqual(bound());
  });

  it("observation-prefork-options-are-independent", async () => {
    const { f, session } = await make();
    expect(f.sockets).toHaveLength(0);
    expect(session.options.operatorIdentity).toStrictEqual(identity("operator", 20, 2));
    expect(session.options.executableSha256).toBe(digest);
    expect(Object.isFrozen(session.options.operatorIdentity)).toBe(true);
    expect(f.opened.some((r) => r.path === "/proc/self/exe")).toBe(true);
    expect(f.opened.some((r) => r.path === "/proc/20/exe")).toBe(true);
    await session.close();
    for (const change of [
      (g: ReturnType<typeof fixture>) => g.text.set("/proc/20/status", Buffer.from("Pid:\t20\nPPid:\t99\nUid:\t1000\t1000\t1000\t1000\n")),
      (g: ReturnType<typeof fixture>) => g.text.set("/proc/20/stat", Buffer.from("20 (dead) Z 2 " + "0 ".repeat(17) + "123 0\n")),
      (g: ReturnType<typeof fixture>) => g.text.set("/proc/20/status", Buffer.from("Pid:\t20\nPPid:\t2\nUid:\t1001\t1001\t1001\t1001\n"))
    ]) { const g = fixture(); change(g); await expect(prepareDevObservation(tuple, "/project", g.io)).rejects.toThrow("OBS_IDENTITY_REFUSED"); expect(g.sockets).toHaveLength(0); }
  });

  it("observation-worker-identity-join-refusals", async () => {
    const mutations = [
      (b: ReturnType<typeof bound>) => { b.identity.pid++; }, (b: ReturnType<typeof bound>) => { b.identity.ppid++; },
      (b: ReturnType<typeof bound>) => { b.identity.osBirth = "unknown"; }, (b: ReturnType<typeof bound>) => { b.identity.osBirth = "87654321-1234-1234-1234-123456789abc:123"; },
      (b: ReturnType<typeof bound>) => { b.identity.generation++; }, (b: ReturnType<typeof bound>) => { b.identity.executableSha256 = "d".repeat(64); },
      (b: ReturnType<typeof bound>) => { b.operatorIdentity.pid++; }, (b: ReturnType<typeof bound>) => { b.attemptId = "d".repeat(64); },
      (b: ReturnType<typeof bound>) => { b.channelId = "d".repeat(64); }, (b: ReturnType<typeof bound>) => { b.observerSha256 = "d".repeat(64); }
    ];
    for (const mutate of mutations) {
      const f = fixture(); f.configure((s) => { s.reply = () => { const b = bound(); mutate(b); return raw(JSON.stringify(b)); }; return undefined; });
      const { session } = await make(f); await expect(session.options.connect(child(), request())).rejects.toThrow(/^OBS_/); await session.close().catch(() => undefined);
      expect(f.sockets[0]!.destroyed).toBe(true);
    }
    for (const correlated of [true, false]) {
      const denied = fixture(); denied.configure((s) => { s.reply = () => encodeControl({ schema: "j06-operator-control/v1", kind: "REFUSED", attemptId: correlated ? attemptId : null, channelId: correlated ? channelId : null, generation: correlated ? 1 : null, code: "OBS_CUSTODY_REFUSED" }); return undefined; });
      const result = await make(denied); await expect(result.session.options.connect(child(), request())).rejects.toThrow(/^OBS_CUSTODY_REFUSED$/);
      expect(result.session.failure?.code).toBe("OBS_CUSTODY_REFUSED"); await result.session.close().catch(() => undefined);
    }
    const unreachable = fixture(); unreachable.configure((s) => { s.beforeConnect = () => { s.emit("error", Object.assign(new Error("synthetic private path"), { code: "ECONNREFUSED" })); }; return undefined; });
    const unavailable = await make(unreachable); await expect(unavailable.session.options.connect(child(), request())).rejects.toThrow(/^OBS_OPERATOR_UNREACHABLE$/);
    expect(unreachable.sockets[0]!.sent).toHaveLength(0); await unavailable.session.close().catch(() => undefined);
    const { session, f } = await make(); const joined = await session.options.connect(child(), request());
    expect(joined.identity).toStrictEqual(bound().identity); expect(joined.stream).toBe(f.sockets[0]); expect(joined.stream.isPaused()).toBe(true);
    session.fail(new Error("private")); await session.close().catch(() => undefined);
    const other = await make(); const exited = child(); Object.assign(exited, { exitCode: 1 });
    await expect(other.session.options.connect(exited, request())).rejects.toThrow("OBS_IDENTITY_REFUSED"); expect(other.f.sockets).toHaveLength(0);
    exited.emit("close", 1, null); await other.session.close().catch(() => undefined);
  });

  it("observation-retained-child-close-is-not-kill-or-exit", async () => {
    for (const failureAt of ["binding", "post-start", "invalid-request"] as const) {
      const f = fixture();
      if (failureAt === "binding") f.configure((s) => { s.reply = () => encodeControl({ schema: "j06-operator-control/v1", kind: "REFUSED", attemptId, channelId, generation: 1, code: "OBS_CUSTODY_REFUSED" }); return undefined; });
      const { session } = await make(f), retained = child(false);
      if (failureAt === "post-start") {
        await session.options.connect(retained, request()); session.fail(new Error("synthetic worker failure"));
      } else await expect(session.options.connect(retained, failureAt === "invalid-request" ? {} as ReturnType<typeof request> : request())).rejects.toThrow(/^OBS_/);
      let settled = false;
      const closing = session.close(); expect(session.close()).toBe(closing);
      const result = closing.catch((error: unknown) => error).finally(() => { settled = true; });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(retained.kill).toHaveBeenCalledWith("SIGKILL"); expect(settled).toBe(false);
        // The process can exit before its stdio closes. Neither a kill nor exit is the close join.
        Object.assign(retained, { signalCode: "SIGKILL" }); retained.emit("exit", null, "SIGKILL");
        await new Promise<void>((resolve) => setImmediate(resolve)); expect(settled).toBe(false);
      } finally { retained.emit("close", null, "SIGKILL"); }
      expect(await result).toMatchObject({ code: expect.stringMatching(/^OBS_/) }); expect(settled).toBe(true);
      expect(retained.listenerCount("close")).toBe(0);
    }
    // Positive clean terminal closure is observed before cleanup; no extra kill or refusal.
    const { session } = await make(), retained = child(false);
    const joined = await session.options.connect(retained, request());
    session.options.onObservation(returned("START", 1, 1)); session.options.onObservation(returned("END", 2, 2));
    joined.stream.resume(); joined.stream.end(); await new Promise<void>((resolve) => joined.stream.once("close", resolve));
    Object.assign(retained, { exitCode: 0 }); retained.emit("exit", 0, null); retained.emit("close", 0, null);
    process.exitCode = 0; await session.close(); expect(process.exitCode).toBe(0); expect(retained.kill).not.toHaveBeenCalled();
    expect(retained.listenerCount("close")).toBe(0);
  });

  it("observation-control-deadline-and-handoff", async () => {
    vi.useFakeTimers();
    const late = fixture(); const originalOpen = late.io.open;
    let releaseOpen!: () => void;
    late.io.open = async (p, flags) => {
      const file = await originalOpen(p, flags);
      if (p !== "/custody/operator") return file;
      return new Promise<ObservationFile>((resolve) => { releaseOpen = () => resolve(file); });
    };
    const preparation = prepareDevObservation(tuple, "/project", late.io).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await preparation).toMatchObject({ code: "OBS_CONTROL_TIMEOUT" });
    releaseOpen(); await vi.advanceTimersByTimeAsync(0); expect(late.opened.every((record) => record.closed)).toBe(true);
    const f = fixture(); f.configure((s) => { s.reply = () => undefined; return undefined; });
    const { session } = await make(f); const result = session.options.connect(child(), request()); const observed = result.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(3999); expect(f.sockets).toHaveLength(1); expect(f.sockets[0]!.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1); expect(await observed).toMatchObject({ code: "OBS_CONTROL_TIMEOUT" });
    f.sockets[0]!.push(encodeControl(bound())); expect(f.sockets[0]!.destroyed).toBe(true); await session.close().catch(() => undefined);
    // Absolute callback-entry cap: sampling and connect consume budget; progress cannot renew it.
    for (const finishInside of [false, true]) {
      const delayed = fixture();
      let clock = 0; delayed.io.now = () => clock;
      const prepared = await make(delayed);
      const originalSampleOpen = delayed.io.open; let delayedSample = false;
      delayed.io.open = async (p, flags) => {
        if (p === "/proc/10" && !delayedSample) {
          delayedSample = true;
          await new Promise<void>((resolve) => setTimeout(resolve, 700));
        }
        return originalSampleOpen(p, flags);
      };
      delayed.configure((s) => {
        s.reply = () => undefined;
        s.connect = (address: string) => { s.addressUsed = address; setTimeout(() => s.emit("connect"), 500); return s; };
        return undefined;
      });
      let settled = false;
      const pending = prepared.session.options.connect(child(), request()).then(
        (value) => { settled = true; return value; }, (error: unknown) => { settled = true; return error; }
      );
      const advance = async (milliseconds: number) => { clock += milliseconds; await vi.advanceTimersByTimeAsync(milliseconds); };
      await advance(699); expect(delayed.sockets).toHaveLength(0); expect(settled).toBe(false);
      await advance(1); expect(delayed.sockets).toHaveLength(1); expect(delayed.sockets[0]!.sent).toHaveLength(0);
      await advance(499); expect(delayed.sockets[0]!.sent).toHaveLength(0);
      await advance(1); expect(delayed.sockets[0]!.sent).toHaveLength(1);
      const stream = delayed.sockets[0]!, reply = encodeControl(bound());
      const chunks = [reply.subarray(0, 2), reply.subarray(2, 9), reply.subarray(9, reply.length - 1)];
      for (const chunk of chunks) { await advance(800); stream.push(chunk); await advance(0); expect(settled).toBe(false); }
      expect(clock).toBe(3600);
      await advance(399); expect(clock).toBe(3999); expect(settled).toBe(false);
      if (finishInside) {
        stream.push(reply.subarray(reply.length - 1)); await advance(0);
        const joined = await pending as Awaited<ReturnType<ObservationOptions["connect"]>>;
        expect(joined.stream).toBe(stream); expect(joined.identity).toEqual(bound().identity);
        expect(stream.isPaused()).toBe(true); expect(settled).toBe(true);
        prepared.session.fail(new Error("synthetic cancellation"));
      } else {
        await advance(1); expect(clock).toBe(4000);
        expect(settled).toBe(true); expect(await pending).toMatchObject({ code: "OBS_CONTROL_TIMEOUT" });
        stream.push(reply.subarray(reply.length - 1)); expect(stream.destroyed).toBe(true);
      }
      await prepared.session.close().catch(() => undefined);
    }
    vi.useRealTimers();
    const g = fixture(); g.configure((s) => { s.reply = () => Buffer.concat([encodeControl(bound()), Buffer.from([0])]); return undefined; });
    const bad = await make(g); await expect(bad.session.options.connect(child(), request())).rejects.toThrow("OBS_CONTROL_SCHEMA"); await bad.session.close().catch(() => undefined);
    const good = await make(); const joined = await good.session.options.connect(child(), request());
    expect(joined.stream).toBe(good.f.sockets[0]); expect(good.f.sockets[0]!.sent).toHaveLength(1);
    const hello = new ControlDecoder().push(good.f.sockets[0]!.sent[0]!) as Record<string, unknown>;
    expect(hello).toEqual({ schema: "j06-operator-control/v1", kind: "HELLO", serverIdentity: identity("server", 10, 2), childPid: 30, request: request() });
    good.session.fail(new Error("cancel")); await good.session.close().catch(() => undefined);
  });

  it("observation-path-custody-races", async () => {
    for (const [p, changes] of [
      ["/custody/operator", { mode: 0o40750 }], [tuple.socketPath, { mode: 0o140666 }], [tuple.socketPath, { uid: 1001 }], [tuple.socketPath, { nlink: 2 }],
      ["/custody", { mode: 0o40777 }], ["/custody/operator", { isSymbolicLink: () => true }]
    ] as const) { const f = fixture(); f.meta.set(p, { ...f.meta.get(p)!, ...changes }); await expect(prepareDevObservation(tuple, "/project", f.io)).rejects.toThrow("OBS_PATH_REFUSED"); }
    for (const root of ["/custody", "/custody/operator", "/custody/operator/project"]) await expect(prepareDevObservation(tuple, root, fixture().io)).rejects.toThrow("OBS_PATH_REFUSED");
    const absent = fixture(); absent.meta.delete(tuple.socketPath);
    await expect(prepareDevObservation(tuple, "/project", absent.io)).rejects.toThrow("OBS_OPERATOR_UNREACHABLE"); expect(absent.sockets).toHaveLength(0);
    const noParent = fixture(); noParent.meta.delete("/custody/operator");
    await expect(prepareDevObservation(tuple, "/project", noParent.io)).rejects.toThrow("OBS_PATH_REFUSED");
    const sticky = fixture(); sticky.meta.set("/custody", metadata("dir", { uid: 0, mode: 0o41777 }));
    const allowed = await make(sticky); await allowed.session.close();
    const wrongProc = fixture(); wrongProc.io.procType = async () => 0;
    await expect(prepareDevObservation(tuple, "/project", wrongProc.io)).rejects.toThrow("OBS_IDENTITY_REFUSED");
    const restarted = await make();
    restarted.f.text.set("/proc/20/stat", Buffer.from("20 (operator) S 2 " + "0 ".repeat(17) + "124 0\n"));
    await expect(restarted.session.options.connect(child(), request())).rejects.toThrow("OBS_IDENTITY_REFUSED"); expect(restarted.f.sockets).toHaveLength(0);
    await restarted.session.close().catch(() => undefined);
    for (const p of ["/custody/operator", tuple.socketPath]) {
      const f = fixture(); f.configure((s) => { s.beforeConnect = () => { f.meta.set(p, { ...f.meta.get(p)!, ino: 999 }); }; return undefined; });
      const { session } = await make(f); await expect(session.options.connect(child(), request())).rejects.toThrow("OBS_PATH_REFUSED"); await session.close().catch(() => undefined);
    }
    const f = fixture(); const { session } = await make(f); await session.options.connect(child(), request());
    expect(f.sockets[0]!.addressUsed).toMatch(/^\/proc\/self\/fd\/[0-9]+\/control\.sock$/);
    const directory = f.opened.find((x) => x.path === "/custody/operator")!; expect(directory.flags & 0x80000).toBe(0x80000);
    session.fail(new Error("cancel")); await session.close().catch(() => undefined); expect(f.opened.every((x) => x.closed)).toBe(true);
  });

  it("observation-matched-reducer-memory-only", async () => {
    const { session } = await make(); await session.options.connect(child(), request());
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true), stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true), log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("synthetic sink trap"));
    // Non-vacuous sink trap: a deliberate copy is seen, then clear it before the real reducer.
    process.stdout.write("synthetic-observation-copy"); expect(stdout).toHaveBeenCalledTimes(1); stdout.mockClear();
    expect(session.options.onObservation(returned("START", 1, 1))).toBeUndefined();
    expect(session.options.onObservation(returned("END", 2, 2))).toBeUndefined();
    expect(session.reducer.phase).toBe("END"); expect(session.reducer.lastSourceSequence).toBe(2); expect(session.reducer.lastCustodyOrdinal).toBe(2);
    expect(stdout).not.toHaveBeenCalled(); expect(stderr).not.toHaveBeenCalled(); expect(log).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    expect(Reflect.ownKeys(session.reducer).sort()).toEqual(["binding", "latch", "phase", "lastSourceSequence", "lastCustodyOrdinal"].sort());
    expect(() => session.options.onObservation(returned("NAMES", 3, 3))).toThrow("OBS_SCOPE_REFUSED");
    expect(session.failure?.code).toBe("OBS_SCOPE_REFUSED"); await session.close().catch(() => undefined);
    for (const kind of ["LOAD_RETURNED", "FIXTURE_SELECTION", "FIXTURE_INVOCATION"]) {
      const good = await make(); await good.session.options.connect(child(), request());
      expect(() => good.session.options.onObservation(returned(kind, 1, 1))).toThrow("OBS_SCOPE_REFUSED"); await good.session.close().catch(() => undefined);
    }
  });

  it("observation-reload-fresh-stream", async () => {
    const { session, f } = await make(); const first = await session.options.connect(child(), request());
    session.options.onObservation(returned("START", 1, 1)); session.options.onObservation(returned("END", 2, 2));
    first.stream.resume(); first.stream.end(); await new Promise<void>((resolve) => first.stream.once("close", resolve));
    const secondRequest = { ...request(2), channelId: "d".repeat(64) };
    const nextChild = child(); Object.assign(nextChild, { pid: 31 });
    const second = await session.options.connect(nextChild, secondRequest);
    expect(second.stream).not.toBe(first.stream); expect(f.sockets).toHaveLength(2); expect(second.identity.generation).toBe(2);
    expect(second.identity.pid).toBe(31); expect(second.identity.osBirth).not.toBe(first.identity.osBirth);
    expect(session.reducer.phase).toBe("BOUND"); expect(session.reducer.lastSourceSequence).toBe(0);
    session.fail(new Error("cancel")); await session.close().catch(() => undefined);
    const g = fixture(); g.configure((s) => { s.reply = () => undefined; return undefined; }); const pending = await make(g);
    const result = pending.session.options.connect(child(), request()).catch((e: unknown) => e);
    pending.session.cancelPending(); expect(await result).toMatchObject({ code: "OBS_SHUTDOWN_REFUSED" }); await pending.session.close().catch(() => undefined);
    expect(g.sockets.every((s) => s.destroyed)).toBe(true);
  });

  it("observation-no-driver-endpoint-claim", async () => {
    const { session, f } = await make(); expect(Reflect.ownKeys(session.options).sort()).toEqual(["attemptId", "connect", "executableSha256", "observerSha256", "onFailure", "onObservation", "operatorIdentity"].sort());
    await session.options.connect(child(), request()); session.options.onObservation(returned("START", 1, 1)); session.options.onObservation(returned("END", 2, 2));
    expect(f.sockets).toHaveLength(1); expect(f.sockets[0]!.sent).toHaveLength(1); // HELLO only; no invented completion/ack.
    expect("receipt" in session).toBe(false); expect("driverReturn" in session).toBe(false);
    session.fail(new Error("cancel")); await session.close().catch(() => undefined);
  });
});
