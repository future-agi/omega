// Opt-in client only. The operator owns the first sink. Local state is not a receipt;
// external driver delivery, its oracle and J06 qualification remain UNKNOWN (S7 Option A).
// A4: observed child stderr is untrusted pass-through in frozen worker/spawn.ts,
// not fixed-code CLI output. The kit must consume it byte-count-only, never persist,
// parse or reflect it. CLI-owned refusal/status output stays fixed-code; it never
// copies delegated error messages. No receipt may contain worker stderr bytes.
// A3: only children delivered to connect can be retained here. A failure between
// fork and connect remains SIGKILL-without-join in frozen spawn.ts: UNKNOWN, exit 1,
// never claimed joined. After connect, a kill request is never a close-event join.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, statfs } from "node:fs/promises";
import { Socket } from "node:net";
import path from "node:path";
import { TextDecoder } from "node:util";
import type { StudioWorkerHostOptions } from "@omega/studio";
import type { OperatorObservationArgs } from "./dev-command.js";

// Public type seam: @omega/studio index.ts:16, worker/host.ts:32-48. No carrier runtime import.
export type ObservationOptions = NonNullable<StudioWorkerHostOptions["observation"]>;
type Request = Parameters<ObservationOptions["connect"]>[1];
type Child = Parameters<ObservationOptions["connect"]>[0];
type Identity = ObservationOptions["operatorIdentity"];
type Observation = Parameters<ObservationOptions["onObservation"]>[0];
type Bound = Awaited<ReturnType<ObservationOptions["connect"]>>;
type ObjectValue = Record<string, unknown>;
const SCHEMA = "j06-operator-control/v1";
const HEX = /^[0-9a-f]{64}$/;
const BIRTH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(0|[1-9][0-9]*)$/;
const ID_KEYS = ["role", "pid", "ppid", "osBirth", "generation", "executableSha256"] as const;
const REQUEST_KEYS = ["attemptId", "channelId", "generation", "executableSha256", "observerSha256", "operatorIdentity"] as const;
export const OBSERVATION_CODES = [
  "OBS_OPTIONS_REFUSED", "OBS_PLATFORM_REFUSED", "OBS_PATH_REFUSED", "OBS_OPERATOR_UNREACHABLE",
  "OBS_CONTROL_TIMEOUT", "OBS_CONTROL_SCHEMA", "OBS_CONTROL_EOF", "OBS_IDENTITY_REFUSED", "OBS_REPLAY_REFUSED",
  "OBS_OBSERVER_PIN_REFUSED", "OBS_CUSTODY_REFUSED", "OBS_SCOPE_REFUSED", "OBS_PREENTRY_REFUSED", "OBS_TRANSPORT_REFUSED", "OBS_SHUTDOWN_REFUSED"
] as const;
export type ObservationCode = typeof OBSERVATION_CODES[number];
export class ObservationError extends Error {
  constructor(readonly code: ObservationCode) { super(code); this.name = "ObservationError"; this.stack = code; Object.freeze(this); }
}
export function observationError(error: unknown, fallback: ObservationCode = "OBS_TRANSPORT_REFUSED"): ObservationError {
  // Never inspect delegated message/stack/cause or copy arbitrary error fields.
  return error instanceof ObservationError && OBSERVATION_CODES.includes(error.code) ? error : new ObservationError(fallback);
}
function requireThat(ok: unknown, code: ObservationCode = "OBS_CONTROL_SCHEMA"): asserts ok {
  if (!ok) throw new ObservationError(code);
}
function object(value: unknown, keys: readonly string[]): ObjectValue {
  requireThat(value !== null && typeof value === "object" && !Array.isArray(value));
  requireThat(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  const own = Reflect.ownKeys(value);
  requireThat(own.length === keys.length && own.every((k) => typeof k === "string" && keys.includes(k)));
  for (const key of keys) { const d = Object.getOwnPropertyDescriptor(value, key); requireThat(d !== undefined && "value" in d); }
  return value as ObjectValue;
}
function integer(value: unknown, min: number, max: number): asserts value is number {
  requireThat(typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max);
}
function digest(value: unknown): asserts value is string { requireThat(typeof value === "string" && HEX.test(value)); }
function identity(value: unknown, role: "server" | "operator" | "worker"): Identity {
  const v = object(value, ID_KEYS); requireThat(v.role === role);
  integer(v.pid, 1, 2147483647); integer(v.ppid, 1, 2147483647);
  integer(v.generation, role === "worker" ? 1 : 0, role === "worker" ? 4096 : 0);
  requireThat(typeof v.osBirth === "string" && BIRTH.test(v.osBirth)); digest(v.executableSha256);
  return v as unknown as Identity;
}
function bootstrap(value: unknown): Request {
  const v = object(value, REQUEST_KEYS); digest(v.attemptId); digest(v.channelId); digest(v.executableSha256); digest(v.observerSha256);
  integer(v.generation, 1, 4096); identity(v.operatorIdentity, "operator"); return v as unknown as Request;
}
function control(value: unknown): ObjectValue {
  requireThat(value !== null && typeof value === "object");
  const k = Object.getOwnPropertyDescriptor(value, "kind"); requireThat(k !== undefined && "value" in k);
  let v: ObjectValue;
  switch (k.value) {
    case "HELLO":
      v = object(value, ["schema", "kind", "serverIdentity", "childPid", "request"]);
      identity(v.serverIdentity, "server"); integer(v.childPid, 1, 2147483647); bootstrap(v.request); break;
    case "BOUND":
      v = object(value, ["schema", "kind", "attemptId", "channelId", "generation", "identity", "operatorIdentity", "observerSha256"]);
      digest(v.attemptId); digest(v.channelId); integer(v.generation, 1, 4096); identity(v.identity, "worker"); identity(v.operatorIdentity, "operator"); digest(v.observerSha256); break;
    case "REFUSED":
      v = object(value, ["schema", "kind", "attemptId", "channelId", "generation", "code"]);
      requireThat(typeof v.code === "string" && (OBSERVATION_CODES as readonly string[]).includes(v.code));
      if (v.attemptId === null || v.channelId === null || v.generation === null) requireThat(v.attemptId === null && v.channelId === null && v.generation === null);
      else { digest(v.attemptId); digest(v.channelId); integer(v.generation, 1, 4096); } break;
    default: throw new ObservationError("OBS_CONTROL_SCHEMA");
  }
  requireThat(v.schema === SCHEMA); return v;
}
function validUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const n = value.charCodeAt(i);
    if (n >= 0xd800 && n <= 0xdbff) { const next = value.charCodeAt(++i); if (!(next >= 0xdc00 && next <= 0xdfff)) return false; }
    else if (n >= 0xdc00 && n <= 0xdfff) return false;
  }
  return true;
}
// JSON.parse is used only for a lexically delimited string. Object keys and numeric
// tokens are checked before object construction; escaped duplicate aliases cannot disappear.
function strictJson(bytes: Buffer): unknown {
  try {
    requireThat(bytes.length >= 1 && bytes.length <= 8192);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    requireThat(!text.startsWith("﻿")); let at = 0;
    const whitespace = () => { while (at < text.length && /[\x20\t\r\n]/.test(text[at]!)) at++; };
    const string = (): string => {
      requireThat(text[at] === '"'); const start = at++;
      while (at < text.length) {
        const c = text[at++]!;
        if (c === "\\") { at++; continue; }
        if (c === '"') { const s: unknown = JSON.parse(text.slice(start, at)); requireThat(typeof s === "string" && validUnicode(s)); return s; }
      }
      throw new ObservationError("OBS_CONTROL_SCHEMA");
    };
    const value = (depth: number): unknown => {
      whitespace(); requireThat(depth <= 4);
      if (text[at] === '"') return string();
      if (text[at] === "{") {
        at++; whitespace(); const result: ObjectValue = Object.create(null) as ObjectValue; const keys = new Set<string>();
        if (text[at] === "}") { at++; return result; }
        for (;;) {
          whitespace(); const key = string(); requireThat(!keys.has(key)); keys.add(key); whitespace(); requireThat(text[at++] === ":");
          result[key] = value(depth + 1); whitespace(); const next = text[at++]; if (next === "}") return result; requireThat(next === ",");
        }
      }
      for (const [token, result] of [["null", null], ["true", true], ["false", false]] as const) {
        if (text.startsWith(token, at)) { at += token.length; return result; }
      }
      const token = /^(?:0|[1-9][0-9]*)/.exec(text.slice(at)); requireThat(token !== null);
      at += token[0].length; const n = Number(token[0]); integer(n, 0, Number.MAX_SAFE_INTEGER); return n;
    };
    const result = value(1); whitespace(); requireThat(at === text.length); return result;
  } catch { throw new ObservationError("OBS_CONTROL_SCHEMA"); }
}
export function encodeControl(value: unknown): Buffer {
  try {
    control(value); const payload = Buffer.from(JSON.stringify(value)); control(strictJson(payload));
    requireThat(payload.length >= 1 && payload.length <= 8192);
    const frame = Buffer.allocUnsafe(4 + payload.length); frame.writeUInt32BE(payload.length); payload.copy(frame, 4); return frame;
  } catch { throw new ObservationError("OBS_CONTROL_SCHEMA"); }
}
export class ControlDecoder {
  private readonly header = Buffer.alloc(4);
  private headerBytes = 0;
  private payload: Buffer | undefined;
  private payloadBytes = 0;
  private complete = false;
  push(chunk: Buffer): ObjectValue | undefined {
    requireThat(Buffer.isBuffer(chunk));
    if (chunk.length === 0) return undefined;
    requireThat(!this.complete); let offset = 0;
    if (this.headerBytes < 4) {
      const n = Math.min(4 - this.headerBytes, chunk.length); chunk.copy(this.header, this.headerBytes, 0, n); this.headerBytes += n; offset += n;
      if (this.headerBytes < 4) return undefined;
      const length = this.header.readUInt32BE(); requireThat(length >= 1 && length <= 8192);
      this.payload = Buffer.allocUnsafe(length);
    }
    const payload = this.payload!; const n = chunk.length - offset;
    requireThat(n <= payload.length - this.payloadBytes); // before retaining/copying any trailing bytes
    chunk.copy(payload, this.payloadBytes, offset); this.payloadBytes += n;
    if (this.payloadBytes !== payload.length) return undefined;
    const decoded = control(strictJson(payload)); this.complete = true; this.payload = undefined; return decoded;
  }
  finish(): void { requireThat(this.complete, "OBS_CONTROL_EOF"); }
}

// Path custody and independent process sampling are a local same-UID trust model,
// not SO_PEERCRED or a cryptographic socket/process binding. Hostile same-UID
// resistance is not established. No native addon, helper process or fallback transport.
// Read-only OS boundary. Tests inject these primitives, not a replacement for custody validation.
export interface ObservationMetadata {
  readonly dev: number; readonly ino: number; readonly uid: number; readonly mode: number; readonly nlink: number;
  readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number;
  isDirectory(): boolean; isSocket(): boolean; isFile(): boolean; isSymbolicLink(): boolean;
}
export interface ObservationFile {
  readonly fd: number;
  stat(): Promise<ObservationMetadata>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}
export interface ObservationIO {
  readonly platform: string; readonly pid: number; readonly ppid: number; readonly uid: number; readonly cwd: string;
  now(): number; setExitCode(code: number): void;
  procType(): Promise<number>;
  lstat(pathname: string): Promise<ObservationMetadata>;
  open(pathname: string, flags: number): Promise<ObservationFile>;
  socket(): Socket;
}
function nativeIO(): ObservationIO {
  return { platform: process.platform, pid: process.pid, ppid: process.ppid, uid: process.geteuid?.() ?? -1, cwd: process.cwd(),
    now: () => performance.now(), setExitCode: (code) => { process.exitCode = code; }, lstat,
    procType: async () => (await statfs("/proc")).type,
    open: async (pathname, flags) => open(pathname, flags), socket: () => new Socket({ allowHalfOpen: true }) };
}
// Linux O_CLOEXEC is not exposed by all Node typings. Linux is required before use;
// passing the flag explicitly supplements libuv's close-on-exec open behavior.
const CLOEXEC = 0x80000;
const readFlags = () => constants.O_RDONLY | constants.O_NOFOLLOW | CLOEXEC;
const directoryFlags = () => readFlags() | constants.O_DIRECTORY;
function sameMeta(a: ObservationMetadata, b: ObservationMetadata): boolean {
  const exact = (m: ObservationMetadata) => [m.dev, m.ino, m.uid, m.mode, m.nlink, m.size].every((v) => Number.isSafeInteger(v) && v >= 0);
  return exact(a) && exact(b) && a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode && a.nlink === b.nlink;
}
function sameExecutable(a: ObservationMetadata, b: ObservationMetadata): boolean {
  return sameMeta(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function sameIdentity(a: Identity, b: Identity): boolean { return ID_KEYS.every((key) => a[key] === b[key]); }
function errorCode(error: unknown): unknown {
  if (error === null || typeof error !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(error, "code"); return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}
class Operation {
  readonly controller = new AbortController();
  private readonly expires: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  constructor(private readonly io: ObservationIO, milliseconds: number) {
    this.expires = io.now() + milliseconds;
    this.timer = setTimeout(() => this.abort(new ObservationError("OBS_CONTROL_TIMEOUT")), milliseconds);
  }
  get signal(): AbortSignal { return this.controller.signal; }
  abort(error: ObservationError): void { if (!this.signal.aborted) this.controller.abort(error); }
  check(): void {
    if (this.io.now() >= this.expires) this.abort(new ObservationError("OBS_CONTROL_TIMEOUT"));
    if (this.signal.aborted) throw observationError(this.signal.reason);
  }
  async run<T>(promise: Promise<T>): Promise<T> {
    // Install handlers even when already cancelled: late I/O rejections stay observed.
    let remove: () => void = () => undefined;
    const stopped = new Promise<never>((_, reject) => {
      const onAbort = () => reject(observationError(this.signal.reason));
      this.signal.addEventListener("abort", onAbort, { once: true }); remove = () => this.signal.removeEventListener("abort", onAbort);
      if (this.signal.aborted) onAbort();
    });
    try { const result = await Promise.race([promise, stopped]); this.check(); return result; }
    finally { remove(); }
  }
  dispose(): void { clearTimeout(this.timer); }
}
interface Binding { readonly request: Request; readonly identity: Identity }
export class ObservationReducer {
  private binding: Binding | undefined;
  phase: "EMPTY" | "BOUND" | "START" | "END" = "EMPTY";
  lastSourceSequence = 0;
  lastCustodyOrdinal = 0;
  constructor(private readonly latch: (error: unknown) => ObservationError) {}
  bind(request: Request, joined: Identity): void {
    requireThat(this.binding === undefined || this.phase === "END", "OBS_REPLAY_REFUSED");
    this.binding = { request, identity: joined }; this.phase = "BOUND"; this.lastSourceSequence = 0; this.lastCustodyOrdinal = 0;
  }
  // CarrierLedger has already joined ACK, original payload, operator identity and custody ordinal.
  // This reducer adds the narrower S5 scope; it neither serializes nor retains the source record.
  observe(record: Observation): void {
    try {
      requireThat(record.kind === "OBSERVATION_RETURN", "OBS_SCOPE_REFUSED");
      const kind = record.payload.observationKind;
      requireThat(kind === "START" || kind === "END", "OBS_SCOPE_REFUSED");
      const b = this.binding; requireThat(b !== undefined, "OBS_REPLAY_REFUSED");
      requireThat(record.schema === "j06-carrier/v1" && record.attemptId === b.request.attemptId && record.channelId === b.request.channelId &&
        sameIdentity(record.identity, b.request.operatorIdentity) && record.payload.sourceChannelId === b.request.channelId, "OBS_IDENTITY_REFUSED");
      const sequence = record.payload.sourceSequence, ordinal = record.payload.custodyOrdinal;
      requireThat(typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence === this.lastSourceSequence + 1 &&
        typeof ordinal === "number" && Number.isSafeInteger(ordinal) && ordinal > this.lastCustodyOrdinal, "OBS_REPLAY_REFUSED");
      if (kind === "START") {
        requireThat(this.phase === "BOUND", "OBS_REPLAY_REFUSED");
        const payload = object(record.payload.observation, ["observerSha256", "beforeUserConfigImport"]);
        requireThat(payload.observerSha256 === b.request.observerSha256, "OBS_OBSERVER_PIN_REFUSED");
        requireThat(payload.beforeUserConfigImport === true, "OBS_SCOPE_REFUSED");
      } else {
        requireThat(this.phase === "START", "OBS_REPLAY_REFUSED");
        requireThat(object(record.payload.observation, ["lastDataSequence"]).lastDataSequence === this.lastSourceSequence, "OBS_REPLAY_REFUSED");
      }
      this.lastSourceSequence = sequence; this.lastCustodyOrdinal = ordinal; this.phase = kind;
    } catch (error) { throw this.latch(error); }
  }
}
export class DevObservation {
  options!: ObservationOptions;
  readonly reducer = new ObservationReducer((error) => this.fail(error));
  private readonly handles = new Set<ObservationFile>();
  private readonly releasing = new WeakMap<ObservationFile, Promise<void>>();
  private readonly sockets = new Set<Socket>();
  private readonly childJoins = new Map<Child, Promise<void>>();
  private readonly retainedChildren = new WeakSet<Child>();
  private directory: ObservationFile | undefined;
  private directoryMeta: ObservationMetadata | undefined;
  private socketMeta: ObservationMetadata | undefined;
  private serverIdentity!: Identity;
  private operatorIdentity!: Identity;
  private pending: Operation | undefined;
  private active: Socket | undefined;
  private lastGeneration = 0;
  private lastChannel = "";
  private stopping = false;
  private closing: Promise<void> | undefined;
  private sticky: ObservationError | undefined;
  private shutdown: (() => void) | undefined;
  constructor(private readonly tuple: OperatorObservationArgs, private root: string, private readonly io: ObservationIO) {
    this.tuple = Object.freeze({ ...tuple });
  }
  get projectRoot(): string { return this.root; }
  get failure(): ObservationError | undefined { return this.sticky; }
  assertHealthy(): void { if (this.sticky !== undefined) throw this.sticky; }
  setShutdown(shutdown: () => void): void { this.shutdown = shutdown; if (this.sticky !== undefined) this.scheduleShutdown(); }
  private scheduleShutdown(): void {
    queueMicrotask(() => { try { this.shutdown?.(); } catch { this.fail(new ObservationError("OBS_SHUTDOWN_REFUSED")); } });
  }
  fail(error: unknown, fallback: ObservationCode = "OBS_TRANSPORT_REFUSED"): ObservationError {
    if (this.sticky === undefined) {
      this.sticky = observationError(error, fallback); this.io.setExitCode(1);
      this.pending?.abort(this.sticky);
      for (const socket of this.sockets) socket.destroy();
      this.scheduleShutdown();
    }
    return this.sticky;
  }
  private async release(file: ObservationFile): Promise<void> {
    if (!this.handles.has(file)) return;
    const previous = this.releasing.get(file); if (previous !== undefined) return previous;
    const work = Promise.resolve().then(() => file.close()).then(() => { this.handles.delete(file); });
    this.releasing.set(file, work);
    try { await work; } catch { throw this.fail(new ObservationError("OBS_SHUTDOWN_REFUSED")); }
    finally { this.releasing.delete(file); }
  }
  private async opened(pathname: string, flags: number, op: Operation): Promise<ObservationFile> {
    op.check();
    const pending = this.io.open(pathname, flags).then(async (file) => {
      this.handles.add(file);
      // A raced open is still owned: a late descriptor must be closed, never adopted.
      if (op.signal.aborted || this.stopping) { await this.release(file); throw observationError(op.signal.reason, "OBS_SHUTDOWN_REFUSED"); }
      return file;
    });
    return op.run(pending);
  }
  private async text(pathname: string, max: number, op: Operation): Promise<string> {
    const file = await this.opened(pathname, readFlags(), op);
    try {
      const bytes = Buffer.alloc(max + 1); let used = 0;
      for (;;) {
        const { bytesRead } = await op.run(file.read(bytes, used, bytes.length - used, used));
        requireThat(Number.isInteger(bytesRead) && bytesRead >= 0 && bytesRead <= bytes.length - used, "OBS_IDENTITY_REFUSED");
        if (bytesRead === 0) break; used += bytesRead; requireThat(used <= max, "OBS_IDENTITY_REFUSED");
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
    } finally { await op.run(this.release(file)); }
  }
  private async sample(pid: number, role: "server" | "operator", op: Operation): Promise<Identity> {
    try {
      const proc = `/proc/${pid}`; const initial = await op.run(this.io.lstat(proc));
      requireThat(initial.isDirectory() && !initial.isSymbolicLink(), "OBS_IDENTITY_REFUSED");
      const directory = await this.opened(proc, directoryFlags(), op);
      try {
        requireThat(sameMeta(initial, await op.run(directory.stat())), "OBS_IDENTITY_REFUSED");
        const readProcess = async () => {
          const stat = await this.text(`${proc}/stat`, 8192, op), status = await this.text(`${proc}/status`, 65536, op);
          const split = stat.lastIndexOf(") "); requireThat(split > 0 && stat.startsWith(`${String(pid)} (`), "OBS_IDENTITY_REFUSED");
          const fields = stat.slice(split + 2).trim().split(/\s+/);
          requireThat(fields.length >= 20 && fields[0] !== "Z" && fields[0] !== "X" && fields[0] !== "x" && /^[1-9][0-9]*$/.test(fields[1] ?? "") && /^(0|[1-9][0-9]*)$/.test(fields[19] ?? ""), "OBS_IDENTITY_REFUSED");
          const parent = Number(fields[1]); const uid = /^Uid:\s+\d+\s+(\d+)\s+\d+\s+\d+\s*$/m.exec(status);
          const reportedPid = /^Pid:\s+(\d+)\s*$/m.exec(status), reportedParent = /^PPid:\s+(\d+)\s*$/m.exec(status);
          requireThat(uid !== null && Number(uid[1]) === this.io.uid && reportedPid !== null && Number(reportedPid[1]) === pid && reportedParent !== null && Number(reportedParent[1]) === parent && parent === this.io.ppid, "OBS_IDENTITY_REFUSED");
          return { parent, ticks: fields[19]! };
        };
        const before = await readProcess();
        const boot = (await this.text("/proc/sys/kernel/random/boot_id", 64, op)).replace(/\n$/, "");
        requireThat(BIRTH.test(`${boot}:${before.ticks}`), "OBS_IDENTITY_REFUSED");
        // These two proc executable links are explicit trusted-kernel exceptions, not arbitrary symlinks.
        const exePath = role === "server" ? "/proc/self/exe" : `${proc}/exe`;
        const exe = await this.opened(exePath, constants.O_RDONLY | CLOEXEC, op);
        let executableSha256: string;
        try {
          const metadata = await op.run(exe.stat()); requireThat(metadata.isFile(), "OBS_IDENTITY_REFUSED");
          const hash = createHash("sha256"), buffer = Buffer.alloc(65536); let offset = 0;
          for (;;) {
            const { bytesRead } = await op.run(exe.read(buffer, 0, buffer.length, offset));
            requireThat(Number.isInteger(bytesRead) && bytesRead >= 0 && bytesRead <= buffer.length, "OBS_IDENTITY_REFUSED");
            if (bytesRead === 0) break; hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
            requireThat(offset <= 536870912, "OBS_IDENTITY_REFUSED");
          }
          requireThat(offset === metadata.size && sameExecutable(metadata, await op.run(exe.stat())), "OBS_IDENTITY_REFUSED");
          const live = await this.opened(exePath, constants.O_RDONLY | CLOEXEC, op);
          try { requireThat(sameExecutable(metadata, await op.run(live.stat())), "OBS_IDENTITY_REFUSED"); }
          finally { await op.run(this.release(live)); }
          executableSha256 = hash.digest("hex");
        } finally { await op.run(this.release(exe)); }
        const after = await readProcess();
        requireThat(before.parent === after.parent && before.ticks === after.ticks && sameMeta(initial, await op.run(directory.stat())) && sameMeta(initial, await op.run(this.io.lstat(proc))), "OBS_IDENTITY_REFUSED");
        return Object.freeze({ role, pid, ppid: before.parent, osBirth: `${boot}:${before.ticks}`, generation: 0, executableSha256 });
      } finally { await op.run(this.release(directory)); }
    } catch (error) { throw observationError(error, "OBS_IDENTITY_REFUSED"); }
  }
  private async directoryChain(pathname: string, custody: boolean, op: Operation): Promise<ObservationMetadata> {
    const parts = pathname.split("/").filter(Boolean); const names = ["/", ...parts.map((_, i) => "/" + parts.slice(0, i + 1).join("/"))];
    let result!: ObservationMetadata;
    for (const name of names) {
      try { result = await op.run(this.io.lstat(name)); }
      catch (error) { throw observationError(error, "OBS_PATH_REFUSED"); }
      requireThat(result.isDirectory() && !result.isSymbolicLink(), "OBS_PATH_REFUSED");
      if (custody) requireThat((result.uid === 0 || result.uid === this.io.uid) &&
        ((result.mode & 0o022) === 0 || (result.uid === 0 && (result.mode & 0o1000) !== 0)), "OBS_PATH_REFUSED");
    }
    return result;
  }
  private async custody(op: Operation, initial = false): Promise<void> {
    try {
      const parent = path.posix.dirname(this.tuple.socketPath);
      const directoryMeta = await this.directoryChain(parent, true, op);
      requireThat(directoryMeta.uid === this.io.uid && (directoryMeta.mode & 0o7777) === 0o700, "OBS_PATH_REFUSED");
      if (initial) this.directory = await this.opened(parent, directoryFlags(), op);
      requireThat(this.directory !== undefined && sameMeta(directoryMeta, await op.run(this.directory.stat())), "OBS_PATH_REFUSED");
      if (this.directoryMeta !== undefined) requireThat(sameMeta(this.directoryMeta, directoryMeta), "OBS_PATH_REFUSED");
      let socketMeta: ObservationMetadata;
      try { socketMeta = await op.run(this.io.lstat(this.tuple.socketPath)); }
      catch (error) {
        if (errorCode(error) === "ENOENT") throw new ObservationError("OBS_OPERATOR_UNREACHABLE");
        throw observationError(error, "OBS_PATH_REFUSED");
      }
      requireThat(socketMeta.isSocket() && !socketMeta.isSymbolicLink() && socketMeta.uid === this.io.uid && (socketMeta.mode & 0o7777) === 0o600 && socketMeta.nlink === 1, "OBS_PATH_REFUSED");
      if (this.socketMeta !== undefined) requireThat(sameMeta(this.socketMeta, socketMeta), "OBS_PATH_REFUSED");
      requireThat(sameMeta(directoryMeta, await op.run(this.directory.stat())) && sameMeta(directoryMeta, await this.directoryChain(parent, true, op)), "OBS_PATH_REFUSED");
      let again: ObservationMetadata;
      try { again = await op.run(this.io.lstat(this.tuple.socketPath)); }
      catch (error) { throw errorCode(error) === "ENOENT" ? new ObservationError("OBS_OPERATOR_UNREACHABLE") : observationError(error, "OBS_PATH_REFUSED"); }
      requireThat(sameMeta(socketMeta, again) && again.isSocket() && !again.isSymbolicLink(), "OBS_PATH_REFUSED");
      this.directoryMeta ??= directoryMeta; this.socketMeta ??= socketMeta;
    } catch (error) { throw observationError(error, "OBS_PATH_REFUSED"); }
  }
  async prepare(): Promise<void> {
    const op = new Operation(this.io, 5000); this.pending = op;
    try {
      requireThat(this.io.platform === "linux", "OBS_PLATFORM_REFUSED");
      requireThat(Number.isInteger(this.io.uid) && this.io.uid >= 0 && this.tuple.operatorPid !== this.io.pid, "OBS_IDENTITY_REFUSED");
      try {
        const proc = await op.run(this.io.lstat("/proc"));
        requireThat(proc.isDirectory() && !proc.isSymbolicLink() && proc.uid === 0 && (proc.mode & 0o022) === 0 && await op.run(this.io.procType()) === 0x9fa0, "OBS_IDENTITY_REFUSED");
      } catch (error) { throw observationError(error, "OBS_IDENTITY_REFUSED"); }
      // Resolve directory-versus-manifest under the SAME preparation deadline, not
      // through the default path's synchronous stat before the timer starts.
      try {
        const candidate = path.resolve(this.root); await this.directoryChain(path.dirname(candidate), false, op);
        const metadata = await op.run(this.io.lstat(candidate));
        requireThat(!metadata.isSymbolicLink() && (metadata.isDirectory() || metadata.isFile()), "OBS_PATH_REFUSED");
        this.root = metadata.isFile() ? path.dirname(candidate) : candidate;
      } catch (error) { throw observationError(error, "OBS_PATH_REFUSED"); }
      const parent = path.posix.dirname(this.tuple.socketPath);
      for (const root of [this.root, this.io.cwd]) {
        const normalized = path.resolve(root);
        const contains = (a: string, b: string) => a === b || b.startsWith(a === "/" ? "/" : a + "/");
        requireThat(!contains(parent, normalized) && !contains(normalized, parent), "OBS_PATH_REFUSED");
        await this.directoryChain(normalized, false, op);
      }
      await this.custody(op, true);
      this.serverIdentity = await this.sample(this.io.pid, "server", op);
      this.operatorIdentity = await this.sample(this.tuple.operatorPid, "operator", op);
      requireThat(this.operatorIdentity.osBirth.split(":")[0] === this.serverIdentity.osBirth.split(":")[0], "OBS_IDENTITY_REFUSED");
      op.check(); this.assertHealthy();
      this.options = Object.freeze({ attemptId: this.tuple.attemptId, observerSha256: this.tuple.observerSha256,
        executableSha256: this.serverIdentity.executableSha256, operatorIdentity: this.operatorIdentity,
        connect: (child: Child, request: Request) => this.connect(child, request),
        onObservation: (record: Observation): void => { this.assertHealthy(); this.reducer.observe(record); },
        onFailure: (error: Error): void => { this.fail(error); }
      });
    } catch (error) { throw this.fail(error); }
    finally { op.dispose(); if (this.pending === op) this.pending = undefined; }
  }
  private retainChild(child: Child): void {
    if (this.retainedChildren.has(child)) return;
    this.retainedChildren.add(child);
    // Subscribe before any validation/await: initial host.start can reject without
    // returning a host. Close, unlike kill/exit, also joins the child's stdio.
    const joined = new Promise<void>((resolve) => {
      child.once("close", () => { this.childJoins.delete(child); resolve(); });
    });
    this.childJoins.set(child, joined);
  }
  private async joinChildren(): Promise<void> {
    for (;;) {
      const pending = [...this.childJoins];
      if (pending.length === 0) return;
      for (const [child] of pending) {
        if (child.exitCode === null && child.signalCode === null && !child.killed) {
          // Host cleanup normally stops the process first. A failed initial start
          // or failed host close still leaves this retained ownership responsible.
          this.fail(new ObservationError("OBS_SHUTDOWN_REFUSED"));
          try { child.kill("SIGKILL"); } catch { this.fail(new ObservationError("OBS_SHUTDOWN_REFUSED")); }
        }
      }
      // No timeout that could let startup refusal finish before the child joins.
      // Re-snapshot for any callback which arrived while this close was pending.
      await Promise.allSettled(pending.map(([, joined]) => joined));
    }
  }
  private alive(child: Child, pid: number): void {
    requireThat(child.pid === pid && pid > 0 && pid <= 2147483647 && child.exitCode === null && child.signalCode === null && !child.killed, "OBS_IDENTITY_REFUSED");
  }
  private async connect(child: Child, supplied: Request): Promise<Bound> {
    const op = new Operation(this.io, 4000); // starts at callback entry, not after preflight
    let socket: Socket | undefined;
    try {
      this.retainChild(child);
      this.assertHealthy(); requireThat(!this.stopping && this.pending === undefined, "OBS_REPLAY_REFUSED"); this.pending = op;
      const parsed = bootstrap(supplied);
      const request: Request = Object.freeze({ ...parsed, operatorIdentity: Object.freeze({ ...parsed.operatorIdentity }) });
      requireThat(request.attemptId === this.tuple.attemptId && request.executableSha256 === this.serverIdentity.executableSha256 && sameIdentity(request.operatorIdentity, this.operatorIdentity), "OBS_IDENTITY_REFUSED");
      requireThat(request.observerSha256 === this.tuple.observerSha256, "OBS_OBSERVER_PIN_REFUSED");
      requireThat(request.generation === this.lastGeneration + 1 && request.channelId !== this.lastChannel &&
        (this.active === undefined || (this.active.destroyed && this.active.readableEnded && this.active.writableFinished && this.reducer.phase === "END")), "OBS_REPLAY_REFUSED");
      const pid = child.pid; requireThat(typeof pid === "number", "OBS_IDENTITY_REFUSED"); this.alive(child, pid);
      const server = await this.sample(this.io.pid, "server", op), operator = await this.sample(this.tuple.operatorPid, "operator", op);
      requireThat(sameIdentity(server, this.serverIdentity) && sameIdentity(operator, this.operatorIdentity), "OBS_IDENTITY_REFUSED");
      await this.custody(op); op.check(); this.alive(child, pid);
      const address = `/proc/self/fd/${this.directory!.fd}/${path.posix.basename(this.tuple.socketPath)}`;
      requireThat(Buffer.byteLength(address) <= 107, "OBS_PATH_REFUSED");
      socket = this.io.socket(); const stream = socket;
      requireThat(!this.sockets.has(stream) && stream !== this.active && !stream.destroyed, "OBS_REPLAY_REFUSED"); this.sockets.add(stream);
      let handed = false, state: "connecting" | "reply" | "bound" = "connecting";
      const fail = (error: unknown) => { const fixed = this.fail(error); op.abort(fixed); };
      const transportError = (error: unknown) => fail(new ObservationError(!handed && (errorCode(error) === "ENOENT" || errorCode(error) === "ECONNREFUSED") ? "OBS_OPERATOR_UNREACHABLE" : "OBS_TRANSPORT_REFUSED"));
      const eof = () => { if (!handed) fail(new ObservationError("OBS_CONTROL_EOF")); };
      const closed = () => { this.sockets.delete(stream); if (!handed) fail(new ObservationError("OBS_CONTROL_EOF")); };
      stream.on("error", transportError); stream.on("end", eof); stream.on("close", closed);
      const childGone = () => fail(new ObservationError("OBS_IDENTITY_REFUSED"));
      child.once("exit", childGone); child.once("error", childGone);
      let resolveReply!: (reply: ObjectValue) => void;
      const reply = new Promise<ObjectValue>((resolve) => { resolveReply = resolve; });
      const decoder = new ControlDecoder();
      const data = (chunk: Buffer) => {
        try {
          requireThat(state === "reply", "OBS_CONTROL_SCHEMA"); const value = decoder.push(chunk);
          if (value !== undefined) { stream.pause(); state = "bound"; resolveReply(value); }
        } catch (error) { fail(error); }
      };
      stream.on("data", data);
      let connected!: () => void; const connection = new Promise<void>((resolve) => { connected = resolve; }); stream.once("connect", connected);
      try {
        stream.connect(address); await op.run(connection);
        await this.custody(op); this.alive(child, pid); op.check(); this.assertHealthy();
        requireThat(stream.readableLength === 0 && !stream.destroyed && !stream.readableEnded, "OBS_CONTROL_SCHEMA");
        const hello = encodeControl({ schema: SCHEMA, kind: "HELLO", serverIdentity: this.serverIdentity, childPid: pid, request });
        state = "reply";
        await op.run(new Promise<void>((resolve, reject) => { stream.write(hello, (error?: Error | null) => error == null ? resolve() : reject(new ObservationError("OBS_TRANSPORT_REFUSED"))); }));
        const value = await op.run(reply); this.alive(child, pid); this.assertHealthy();
        if (value.kind === "REFUSED") {
          requireThat((value.attemptId === null && value.channelId === null && value.generation === null) ||
            (value.attemptId === request.attemptId && value.channelId === request.channelId && value.generation === request.generation), "OBS_REPLAY_REFUSED");
          throw new ObservationError(value.code as ObservationCode);
        }
        requireThat(value.kind === "BOUND", "OBS_CONTROL_SCHEMA");
        requireThat(value.attemptId === request.attemptId && value.channelId === request.channelId && value.generation === request.generation, "OBS_REPLAY_REFUSED");
        requireThat(value.observerSha256 === request.observerSha256, "OBS_OBSERVER_PIN_REFUSED");
        const joined = identity(value.identity, "worker");
        requireThat(sameIdentity(identity(value.operatorIdentity, "operator"), request.operatorIdentity) && joined.pid === pid && joined.ppid === this.io.pid &&
          joined.generation === request.generation && joined.executableSha256 === request.executableSha256 && joined.osBirth.split(":")[0] === this.serverIdentity.osBirth.split(":")[0], "OBS_IDENTITY_REFUSED");
        requireThat(stream.readableLength === 0 && !stream.destroyed && !stream.readableEnded, "OBS_CONTROL_SCHEMA");
        const frozen = Object.freeze({ ...joined }); op.check(); this.reducer.bind(request, frozen);
        this.lastGeneration = request.generation; this.lastChannel = request.channelId; this.active = stream;
        handed = true; // carrier installs listeners and resumes this SAME paused stream
        return { identity: frozen, stream };
      } finally {
        stream.off("data", data); stream.off("connect", connected); child.off("exit", childGone); child.off("error", childGone);
        // Error/EOF/close guards stay attached across the handoff gap; no control writer remains.
      }
    } catch (error) { socket?.destroy(); throw this.fail(error); }
    finally { op.dispose(); if (this.pending === op) this.pending = undefined; }
  }
  cancelPending(): void {
    this.stopping = true;
    if (this.pending !== undefined) this.fail(new ObservationError("OBS_SHUTDOWN_REFUSED"));
  }
  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.cancelPending();
    this.closing = Promise.resolve().then(async () => {
      // Called after worker.close joined END/ACK/return and both directions. Never truncate clean END.
      if (this.active !== undefined && (this.reducer.phase !== "END" || !this.active.readableEnded || !this.active.writableFinished)) this.fail(new ObservationError("OBS_SHUTDOWN_REFUSED"));
      if (this.sticky !== undefined) for (const socket of this.sockets) socket.destroy();
      const closingSockets = [...this.sockets].map((socket) => socket.closed ? Promise.resolve() : new Promise<void>((resolve) => {
        const closed = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          socket.off("close", closed); this.fail(new ObservationError("OBS_SHUTDOWN_REFUSED")); socket.destroy(); resolve();
        }, 5000);
        socket.once("close", closed);
      }));
      const closingChildren = this.joinChildren();
      const results = await Promise.allSettled([...this.handles].map((file) => this.release(file)));
      if (results.some((result) => result.status === "rejected")) this.fail(new ObservationError("OBS_SHUTDOWN_REFUSED"));
      await Promise.allSettled([...closingSockets, closingChildren]);
      this.assertHealthy();
    });
    void this.closing.catch(() => undefined); return this.closing;
  }
}
export async function prepareDevObservation(tuple: OperatorObservationArgs, root: string, io: ObservationIO = nativeIO()): Promise<DevObservation> {
  const observation = new DevObservation(tuple, root, io);
  try { await observation.prepare(); return observation; }
  catch (error) {
    // Do not let a stalled close mask the preparation deadline. Cleanup keeps ownership
    // of already-open and late-arriving handles; the invocation is already a refusal.
    void observation.close().catch(() => undefined); throw observationError(error);
  }
}
