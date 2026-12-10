// Opt-in J06 transport only. No original-evidence sink, IPC multiplexing, loader hooks or claims
// about evaluation/provider history/registry completeness/egress. Operator custody remains external.
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { Duplex } from "node:stream";
import { TextDecoder } from "node:util";

const MAX_PAYLOAD = 1048576;
const MAX_FRAMES = 16;
const MAX_BYTES = 2097152;
const DEADLINE = 5000;
const SCHEMA = "j06-carrier/v1";
const FLAG = "--studio-observation-fd4";
const IDENTITY_KEYS = ["role", "pid", "ppid", "osBirth", "generation", "executableSha256"] as const;
const DATA_KINDS = ["START", "NAMES", "LOAD_RETURNED", "FIXTURE_SELECTION", "FIXTURE_INVOCATION", "END"] as const;
export type CarrierDataKind = typeof DATA_KINDS[number];
export type CarrierKind = CarrierDataKind | "ACK" | "OBSERVATION_RETURN";
export interface CarrierIdentity {
  readonly role: string;
  readonly pid: number;
  readonly ppid: number;
  readonly osBirth: string;
  readonly generation: number;
  readonly executableSha256: string;
}
export interface CarrierEnvelope {
  readonly schema: "j06-carrier/v1";
  readonly kind: CarrierKind;
  readonly attemptId: string;
  readonly channelId: string;
  readonly identity: CarrierIdentity;
  readonly sequence: number;
  readonly payload: Readonly<Record<string, unknown>>;
}
export interface CarrierBinding {
  readonly attemptId: string;
  readonly channelId: string;
  readonly identity: CarrierIdentity;
  readonly operatorIdentity: CarrierIdentity;
}
interface Bootstrap {
  readonly attemptId: string;
  readonly channelId: string;
  readonly generation: number;
  readonly executableSha256: string;
  readonly observerSha256: string;
  readonly operatorIdentity: CarrierIdentity;
}
export interface StudioObservationOptions {
  readonly attemptId: string;
  readonly observerSha256: string;
  readonly executableSha256: string;
  /** Independently joined operator identity, NOT a worker-supplied identity. */
  readonly operatorIdentity: CarrierIdentity;
  /** Before reading worker reports: retain the child handle, independently observe OS birth and
   * executable, enroll this expected generation, and return its distinct duplex operator endpoint.
   * The operator owns the FIRST sink and fsyncs exact originals before ACK/OBSERVATION_RETURN.
   * No identity is learned from incoming records. A missing binding times out; there is no fallback.
   */
  readonly connect: (child: ChildProcess, request: Readonly<Bootstrap>) => Promise<{
    readonly identity: CarrierIdentity; readonly stream: Duplex;
  }>;
  /** Synchronous, memory-only driver reducer. Only matched returns after an ACK reach it. */
  readonly onObservation: (record: CarrierEnvelope) => void;
  /** Sticky failure input to operator adjudication, including a crash AFTER terminal transport. */
  readonly onFailure: (error: Error) => void;
}
export interface StudioSpawnObservationOptions extends StudioObservationOptions { readonly generation: number }
export interface StudioObservationSession {
  readonly ready: Promise<void>;
  readonly failed: Promise<never>;
  readonly closed: Promise<void>;
  /** Transport completeness only, not owned-process closure or custody acceptance. */
  readonly complete: boolean;
  abort(error: Error): void;
}

function refusal(code: string): Error { return new Error(`Studio observation: ${code}`); }
function requireThat(ok: unknown, code: string): asserts ok { if (!ok) throw refusal(code); }
function unicode(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(++i); if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}
function text(value: unknown): asserts value is string {
  requireThat(typeof value === "string" && value.length > 0, "schema string");
  requireThat(unicode(value), "invalid unicode");
}
function integer(value: unknown, min = 0): asserts value is number {
  requireThat(typeof value === "number" && Number.isSafeInteger(value) && value >= min, "schema integer");
}
function digest(value: unknown): void { requireThat(typeof value === "string" && /^[a-f0-9]{64}$/.test(value), "schema digest"); }
function object(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  requireThat(value !== null && typeof value === "object" && !Array.isArray(value), "schema object");
  const prototype = Object.getPrototypeOf(value);
  requireThat(prototype === null || prototype === Object.prototype, "schema prototype");
  const actual = Reflect.ownKeys(value);
  requireThat(actual.length === keys.length && actual.every((key) => typeof key === "string" && keys.includes(key)), "schema keys");
  // Encoding also refuses accessors; wire objects are freshly parsed null-prototype data objects.
  requireThat(actual.every((key) => Object.getOwnPropertyDescriptor(value, key)?.get === undefined &&
    Object.getOwnPropertyDescriptor(value, key)?.set === undefined), "schema accessor");
}
function checkIdentity(value: unknown): asserts value is CarrierIdentity {
  object(value, IDENTITY_KEYS); text(value.role); integer(value.pid, 1); integer(value.ppid, 1);
  text(value.osBirth); integer(value.generation); digest(value.executableSha256);
}
function dataKind(value: unknown): value is CarrierDataKind { return DATA_KINDS.includes(value as CarrierDataKind); }
function checkPayload(kind: CarrierKind, value: unknown): void {
  switch (kind) {
    case "START": object(value, ["observerSha256", "beforeUserConfigImport"]); digest(value.observerSha256);
      requireThat(value.beforeUserConfigImport === true, "START before import"); return;
    case "NAMES": object(value, ["names"]);
      requireThat(Array.isArray(value.names) && value.names.every((name: unknown) => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)), "schema names-only"); return;
    case "LOAD_RETURNED": object(value, ["artifactSha256", "factoryMapId", "evaluated"]);
      digest(value.artifactSha256); text(value.factoryMapId); requireThat(value.evaluated === null, "schema evaluated must be null"); return;
    case "FIXTURE_SELECTION": case "FIXTURE_INVOCATION":
      object(value, kind === "FIXTURE_SELECTION" ? ["runId", "providerId"] : ["runId", "providerId", "method"]);
      text(value.runId); requireThat(value.providerId === "j06-scripted", "schema provider");
      if (kind === "FIXTURE_INVOCATION") requireThat(value.method === "generate" || value.method === "stream", "schema method"); return;
    case "END": object(value, ["lastDataSequence"]); integer(value.lastDataSequence); return;
    case "ACK": case "OBSERVATION_RETURN":
      object(value, kind === "ACK" ? ["sourceChannelId", "sourceSequence", "custodyOrdinal"] :
        ["sourceChannelId", "sourceSequence", "custodyOrdinal", "observationKind", "observation"]);
      text(value.sourceChannelId); integer(value.sourceSequence, 1); integer(value.custodyOrdinal, 1);
      if (kind === "OBSERVATION_RETURN") {
        requireThat(dataKind(value.observationKind), "schema observation kind"); checkPayload(value.observationKind, value.observation);
      } return;
    default: throw refusal("schema kind");
  }
}
function checkEnvelope(value: unknown): asserts value is CarrierEnvelope {
  object(value, ["schema", "kind", "attemptId", "channelId", "identity", "sequence", "payload"]);
  requireThat(value.schema === SCHEMA, "schema version");
  requireThat(dataKind(value.kind) || value.kind === "ACK" || value.kind === "OBSERVATION_RETURN", "schema kind");
  text(value.attemptId); text(value.channelId); checkIdentity(value.identity); integer(value.sequence, 1); checkPayload(value.kind, value.payload);
}

// All numeric fields in this protocol are safe integers. Check the literal's exact decimal value,
// too: a fractional or over-precision literal that rounds to an integer must not alias a sequence.
function exactInteger(token: string, parsed: number): void {
  requireThat(Number.isSafeInteger(parsed), "schema integer precision");
  const unsigned = token.startsWith("-") ? token.slice(1) : token;
  const [coefficient, power] = unsigned.toLowerCase().split("e");
  const [whole, fraction = ""] = coefficient!.split(".");
  let digits = (whole! + fraction).replace(/^0+/, "");
  if (digits === "") return;
  const scale = (power === undefined ? 0 : Number(power)) - fraction.length;
  requireThat(Number.isSafeInteger(scale), "schema integer precision");
  if (scale < 0) {
    requireThat(-scale <= digits.length && /^0*$/.test(digits.slice(digits.length + scale)), "schema integer precision");
    digits = digits.slice(0, digits.length + scale);
  } else {
    requireThat(digits.length + scale <= 16, "schema integer precision"); digits += "0".repeat(scale);
  }
  requireThat(digits.length <= 16 && BigInt(digits || "0") <= BigInt(Number.MAX_SAFE_INTEGER), "schema integer precision");
}

// JSON.parse alone cannot reject duplicate keys or overflowing numeric literals. Parse the grammar
// before schema validation; decoded key spelling (including escaped aliases) determines uniqueness.
function strictJson(source: string): unknown {
  let at = 0;
  const whitespace = () => { while (at < source.length && /[ \t\r\n]/.test(source[at]!)) at++; };
  const string = (): string => {
    const from = at++; let escaped = false;
    while (at < source.length) {
      const c = source[at++]!;
      if (!escaped && c === '"') {
        let result: unknown;
        try { result = JSON.parse(source.slice(from, at)); } catch { throw refusal("invalid JSON string"); }
        requireThat(typeof result === "string" && unicode(result), "invalid unicode"); return result;
      }
      if (escaped) escaped = false; else if (c === "\\") escaped = true;
    }
    throw refusal("invalid JSON string");
  };
  const value = (depth: number): unknown => {
    requireThat(depth <= 32, "schema nesting limit"); whitespace(); const c = source[at];
    if (c === '"') return string();
    if (c === "{") {
      at++; whitespace(); const result: Record<string, unknown> = Object.create(null); const keys = new Set<string>();
      if (source[at] === "}") { at++; return result; }
      for (;;) {
        requireThat(source[at] === '"', "invalid JSON key"); const key = string();
        requireThat(!keys.has(key), "duplicate JSON key"); keys.add(key); whitespace();
        requireThat(source[at++] === ":", "invalid JSON colon"); result[key] = value(depth + 1); whitespace();
        if (source[at] === "}") { at++; return result; }
        requireThat(source[at++] === ",", "invalid JSON object"); whitespace();
      }
    }
    if (c === "[") {
      at++; whitespace(); const result: unknown[] = [];
      if (source[at] === "]") { at++; return result; }
      for (;;) {
        result.push(value(depth + 1)); whitespace(); if (source[at] === "]") { at++; return result; }
        requireThat(source[at++] === ",", "invalid JSON array"); whitespace();
      }
    }
    for (const [token, result] of [["true", true], ["false", false], ["null", null]] as const) {
      if (source.startsWith(token, at)) { at += token.length; return result; }
    }
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(at));
    requireThat(number !== null, "invalid JSON value"); at += number[0].length;
    const parsed = Number(number[0]); requireThat(Number.isFinite(parsed), "nonfinite JSON number"); exactInteger(number[0], parsed); return parsed;
  };
  const result = value(0); whitespace(); requireThat(at === source.length, "invalid JSON trailing bytes"); return result;
}
function decodeJson(bytes: Buffer): unknown {
  requireThat(bytes.length >= 1 && bytes.length <= MAX_PAYLOAD, "frame length");
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw refusal("invalid utf8"); }
  return strictJson(source);
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}
export function parseCarrierPayload(bytes: Buffer): CarrierEnvelope {
  const value = decodeJson(bytes); checkEnvelope(value); return freeze(value);
}
export function encodeCarrierFrame(record: CarrierEnvelope): Buffer {
  checkEnvelope(record); const bytes = Buffer.from(JSON.stringify(record), "utf8");
  requireThat(bytes.length >= 1 && bytes.length <= MAX_PAYLOAD, "frame length");
  const header = Buffer.alloc(4); header.writeUInt32BE(bytes.length); return Buffer.concat([header, bytes]);
}
export class CarrierDecoder {
  private readonly header = Buffer.alloc(4);
  private headerBytes = 0;
  private payload: Buffer | undefined;
  private payloadBytes = 0;
  private ended = false;
  private broken = false;
  push(chunk: Buffer, accept: (frame: { readonly record: CarrierEnvelope; readonly bytes: Buffer }) => void): void {
    requireThat(!this.ended && !this.broken && Buffer.isBuffer(chunk), "decoder closed or nonbytes");
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (this.payload === undefined) {
          const n = Math.min(4 - this.headerBytes, chunk.length - offset);
          chunk.copy(this.header, this.headerBytes, offset, offset + n); offset += n; this.headerBytes += n;
          if (this.headerBytes !== 4) continue;
          const length = this.header.readUInt32BE(); requireThat(length >= 1 && length <= MAX_PAYLOAD, "frame length");
          this.payload = Buffer.alloc(length); this.payloadBytes = 0;
        }
        const n = Math.min(this.payload.length - this.payloadBytes, chunk.length - offset);
        chunk.copy(this.payload, this.payloadBytes, offset, offset + n); offset += n; this.payloadBytes += n;
        if (this.payloadBytes !== this.payload.length) continue;
        const record = parseCarrierPayload(this.payload);
        // Exact original bytes, not reserialized JSON, are relayed to the operator's first sink.
        const bytes = Buffer.concat([this.header, this.payload]); this.headerBytes = 0; this.payload = undefined; this.payloadBytes = 0;
        accept({ record, bytes });
      }
    } catch (error) { this.broken = true; throw error; }
  }
  finish(): void {
    requireThat(!this.broken, "decoder failed"); this.ended = true;
    requireThat(this.headerBytes === 0 && this.payload === undefined, "truncated frame");
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  // Rejections remain observable on the original promise, without unhandled-rejection races during setup.
  void promise.catch(() => undefined); return { promise, resolve, reject };
}
function sameIdentity(a: CarrierIdentity, b: CarrierIdentity): boolean { return IDENTITY_KEYS.every((key) => a[key] === b[key]); }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  const encoded = JSON.stringify(value); requireThat(encoded !== undefined, "schema JSON value"); return encoded;
}
interface Pending {
  readonly record: CarrierEnvelope;
  readonly bytes: number;
  readonly done: ReturnType<typeof deferred<void>>;
  readonly timer: ReturnType<typeof setTimeout>;
  written: boolean;
  ordinal: number | undefined;
  returned: boolean;
}
/** Internal protocol state. A throwing method is fatal to its transport; callers MUST abort it.
 * Pending bounds include queued/writing frames until write completion AND ACK AND matching return.
 */
export class CarrierLedger {
  private readonly startWait = deferred<void>();
  private readonly failureWait = deferred<never>();
  private readonly endWait = deferred<void>();
  readonly ready = this.startWait.promise;
  readonly failed = this.failureWait.promise;
  readonly terminal = this.endWait.promise;
  private readonly pending = new Map<number, Pending>();
  private bytes = 0;
  private sequence = 0;
  private operatorSequence = 0;
  private ackSequence = 0;
  private returnSequence = 0;
  private lastOrdinal = 0;
  private started = false;
  private ended = false;
  private failure: Error | undefined;
  private readonly startupTimer: ReturnType<typeof setTimeout>;
  constructor(private readonly binding: CarrierBinding) {
    checkIdentity(binding.identity); checkIdentity(binding.operatorIdentity); text(binding.attemptId); text(binding.channelId);
    this.startupTimer = setTimeout(() => this.abort(refusal("startup timeout: missing START/ack/return")), DEADLINE);
  }
  get pendingFrames(): number { return this.pending.size; }
  get lastSequence(): number { return this.sequence; }
  get complete(): boolean { return this.failure === undefined && this.ended && this.pending.size === 0; }
  add(record: CarrierEnvelope, bytes: number): Promise<void> {
    if (this.failure !== undefined) throw this.failure;
    checkEnvelope(record); requireThat(dataKind(record.kind), "producer direction");
    requireThat(record.attemptId === this.binding.attemptId && record.channelId === this.binding.channelId &&
      sameIdentity(record.identity, this.binding.identity), "producer identity join");
    requireThat(record.sequence === this.sequence + 1, "producer sequence gap or duplicate");
    requireThat(!this.ended, "record after END");
    if (this.sequence === 0) requireThat(record.kind === "START", "missing START");
    else requireThat(this.started && record.kind !== "START", "START not acknowledged or duplicate START");
    if (record.kind === "END") requireThat(record.payload.lastDataSequence === this.sequence, "END sequence join");
    integer(bytes, 5); requireThat(bytes <= MAX_PAYLOAD + 4, "frame length");
    requireThat(this.pending.size < MAX_FRAMES && this.bytes + bytes <= MAX_BYTES, "queue overflow");
    const done = deferred<void>();
    const timer = setTimeout(() => this.abort(refusal("ack/return or write timeout")), DEADLINE);
    this.pending.set(record.sequence, { record, bytes, done, timer, written: false, ordinal: undefined, returned: false });
    this.bytes += bytes; this.sequence = record.sequence; if (record.kind === "END") this.ended = true;
    return done.promise;
  }
  written(sequence: number): void {
    if (this.failure !== undefined) return;
    const pending = this.pending.get(sequence); requireThat(pending !== undefined && !pending.written, "write sequence");
    pending.written = true; this.settle(pending);
  }
  receive(record: CarrierEnvelope): void {
    if (this.failure !== undefined) throw this.failure;
    checkEnvelope(record); requireThat(record.kind === "ACK" || record.kind === "OBSERVATION_RETURN", "operator direction");
    requireThat(record.attemptId === this.binding.attemptId && record.channelId === this.binding.channelId &&
      sameIdentity(record.identity, this.binding.operatorIdentity), "operator identity join");
    requireThat(record.sequence === this.operatorSequence + 1, "operator sequence gap or duplicate");
    const sourceSequence = record.payload.sourceSequence as number;
    requireThat(record.payload.sourceChannelId === this.binding.channelId, "source channel join");
    const pending = this.pending.get(sourceSequence); requireThat(pending !== undefined, "unexpected source sequence");
    const ordinal = record.payload.custodyOrdinal as number;
    if (record.kind === "ACK") {
      requireThat(pending.ordinal === undefined && sourceSequence === this.ackSequence + 1 && ordinal > this.lastOrdinal, "ack sequence or custody ordinal");
      pending.ordinal = ordinal; this.ackSequence = sourceSequence; this.lastOrdinal = ordinal;
    } else {
      requireThat(!pending.returned && sourceSequence === this.returnSequence + 1 && pending.ordinal === ordinal, "return before ack or custody mismatch");
      requireThat(record.payload.observationKind === pending.record.kind &&
        canonical(record.payload.observation) === canonical(pending.record.payload), "observation mismatch");
      pending.returned = true; this.returnSequence = sourceSequence;
    }
    this.operatorSequence = record.sequence; this.settle(pending);
  }
  private settle(pending: Pending): void {
    if (!pending.written || pending.ordinal === undefined || !pending.returned) return;
    clearTimeout(pending.timer); this.pending.delete(pending.record.sequence); this.bytes -= pending.bytes;
    if (pending.record.kind === "START") { this.started = true; clearTimeout(this.startupTimer); this.startWait.resolve(undefined); }
    pending.done.resolve(undefined); if (this.complete) this.endWait.resolve(undefined);
  }
  async drain(): Promise<void> { if (this.failure !== undefined) throw this.failure; await Promise.all([...this.pending.values()].map((p) => p.done.promise)); }
  finishInput(): void { requireThat(this.complete, "missing END/ack/return at disconnect"); }
  abort(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error; clearTimeout(this.startupTimer);
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.done.reject(error); }
    this.pending.clear(); this.bytes = 0; this.startWait.reject(error); this.endWait.reject(error); this.failureWait.reject(error);
  }
}

/** One writer per endpoint. At most one write in flight; wait for BOTH callback and drain.
 * Counts include the in-flight frame, and are checked before storing anything in the queue.
 */
class SerialWriter {
  private readonly jobs: { bytes: Buffer; done: () => void }[] = [];
  private bytes = 0;
  private writing = false;
  private broken = false;
  private readonly idle = new Set<ReturnType<typeof deferred<void>>>();
  private cancel: (() => void) | undefined;
  constructor(private readonly stream: Duplex, private readonly fail: (error: Error) => void) {}
  write(bytes: Buffer, done: () => void = () => undefined): void {
    requireThat(!this.broken, "writer closed");
    requireThat(this.jobs.length < MAX_FRAMES && this.bytes + bytes.length <= MAX_BYTES, "queue overflow");
    this.jobs.push({ bytes, done }); this.bytes += bytes.length; this.pump();
  }
  private pump(): void {
    if (this.broken || this.writing || this.jobs.length === 0) return;
    this.writing = true; const job = this.jobs[0]!;
    let returned = false; let callback = false; let writable = false; let drained = false; let finished = false;
    const timer = setTimeout(() => this.fail(refusal("backpressure timeout")), DEADLINE);
    const cleanup = () => { clearTimeout(timer); this.stream.off("drain", onDrain); };
    const advance = () => {
      if (finished || this.broken || !returned || !callback || (!writable && !drained)) return;
      finished = true; cleanup(); this.cancel = undefined; this.jobs.shift(); this.bytes -= job.bytes.length; this.writing = false;
      try { job.done(); } catch { this.fail(refusal("write completion failed")); return; }
      if (this.jobs.length === 0) { for (const wait of this.idle) wait.resolve(undefined); this.idle.clear(); }
      // Avoid recursive synchronous fake-stream callbacks, while retaining the single-writer lock.
      queueMicrotask(() => this.pump());
    };
    const onDrain = () => { drained = true; advance(); };
    this.cancel = cleanup; this.stream.once("drain", onDrain);
    try {
      writable = this.stream.write(job.bytes, (error?: Error | null) => {
        if (error != null) { cleanup(); this.fail(refusal("descriptor write failed")); return; }
        callback = true; advance();
      });
      returned = true; advance();
    } catch { cleanup(); this.fail(refusal("descriptor write failed")); }
  }
  drain(): Promise<void> {
    if (this.broken) return Promise.reject(refusal("writer closed"));
    if (this.jobs.length === 0) return Promise.resolve();
    const wait = deferred<void>(); this.idle.add(wait); return wait.promise;
  }
  abort(error: Error): void {
    this.broken = true; this.cancel?.(); this.jobs.length = 0; this.bytes = 0;
    for (const wait of this.idle) wait.reject(error); this.idle.clear();
  }
}

/** Producer endpoint. Only this serializer writes fd4; no raw descriptor is exposed to observers. */
export class CarrierProducer {
  private readonly ledger: CarrierLedger;
  private readonly decoder = new CarrierDecoder();
  private readonly writer: SerialWriter;
  private readonly closeWait = deferred<void>();
  private started = false;
  private closing = false;
  private inputEnded = false;
  private failure: Error | undefined;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  readonly failed: Promise<never>;
  constructor(private readonly stream: Duplex, private readonly binding: CarrierBinding) {
    this.ledger = new CarrierLedger(binding); this.failed = this.ledger.failed;
    this.writer = new SerialWriter(stream, (error) => this.abort(error));
    void this.failed.catch((error: Error) => this.abort(error));
    stream.on("data", (chunk: Buffer) => { try { this.decoder.push(chunk, ({ record }) => this.ledger.receive(record)); } catch { this.abort(refusal("operator frame refused")); } });
    stream.on("error", () => this.abort(refusal("descriptor error")));
    stream.on("end", () => {
      try {
        this.decoder.finish(); this.ledger.finishInput(); requireThat(this.closing, "disconnect before END");
        this.inputEnded = true; clearTimeout(this.closeTimer); this.closeWait.resolve(undefined);
      } catch { this.abort(refusal("disconnect before END/ack/return")); }
    });
    stream.on("close", () => { if (!this.inputEnded) this.abort(refusal("descriptor closed before end")); });
  }
  get complete(): boolean { return this.inputEnded && this.failure === undefined && this.ledger.complete; }
  async start(observerSha256: string): Promise<void> {
    requireThat(!this.started && !this.closing, "duplicate START"); this.started = true;
    await this.emit("START", { observerSha256, beforeUserConfigImport: true });
  }
  async send(kind: Exclude<CarrierDataKind, "START" | "END">, payload: Readonly<Record<string, unknown>>): Promise<void> {
    requireThat(this.started && !this.closing && kind !== ("START" as string) && kind !== ("END" as string), "producer lifecycle");
    await this.emit(kind, payload);
  }
  private emit(kind: CarrierDataKind, payload: Readonly<Record<string, unknown>>): Promise<void> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    try {
      const bytes = encodeCarrierFrame({ schema: SCHEMA, kind, attemptId: this.binding.attemptId, channelId: this.binding.channelId,
        identity: this.binding.identity, sequence: this.ledger.lastSequence + 1, payload });
      // Retain an immutable validated snapshot, not the caller's mutable payload.
      const record = parseCarrierPayload(bytes.subarray(4)); const pending = this.ledger.add(record, bytes.length);
      this.writer.write(bytes, () => this.ledger.written(record.sequence)); return pending;
    } catch { const error = refusal("producer frame/queue refused"); this.abort(error); return Promise.reject(error); }
  }
  async finish(): Promise<void> {
    requireThat(this.started && !this.closing, "producer lifecycle"); this.closing = true;
    try {
      await this.ledger.drain(); await this.emit("END", { lastDataSequence: this.ledger.lastSequence });
      await this.writer.drain(); this.closeTimer = setTimeout(() => this.abort(refusal("terminal close timeout")), DEADLINE);
      this.stream.end(); await this.closeWait.promise;
    } catch { this.abort(refusal("terminal END/ack/return failed")); throw this.failure; }
  }
  abort(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error; clearTimeout(this.closeTimer); this.ledger.abort(error); this.writer.abort(error); this.closeWait.reject(error); this.stream.destroy();
  }
}

// Linux representation is boot-id:start-ticks, joined to independently observed retained child
// evidence by the operator. This SELF sample is only a report, never its own authentication.
// Other OS samplers require separate review; fail BEFORE fork instead of inventing a birth proof.
function selfBirth(): string {
  requireThat(process.platform === "linux", "OS birth sampler unsupported");
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = readFileSync("/proc/self/stat", "utf8");
  const end = stat.lastIndexOf(")"); const ticks = stat.slice(end + 2).split(" ")[19];
  requireThat(/^[a-f0-9-]{36}$/.test(boot) && end > 0 && ticks !== undefined && /^[0-9]+$/.test(ticks), "OS birth unavailable");
  return `${boot}:${ticks}`;
}
function bootstrap(value: unknown): asserts value is Bootstrap {
  object(value, ["attemptId", "channelId", "generation", "executableSha256", "observerSha256", "operatorIdentity"]);
  text(value.attemptId); text(value.channelId); integer(value.generation, 1); digest(value.executableSha256); digest(value.observerSha256); checkIdentity(value.operatorIdentity);
}
/** Called only behind the worker entry's constant argv check, before it installs load handlers. */
export async function startWorkerObservation(args: readonly string[]): Promise<CarrierProducer> {
  requireThat(args.length === 2 && args[0] === FLAG && args[1] !== undefined, "invalid explicit observation bootstrap");
  const config = decodeJson(Buffer.from(args[1], "utf8")); bootstrap(config);
  const identity: CarrierIdentity = { role: "worker", pid: process.pid, ppid: process.ppid, osBirth: selfBirth(),
    generation: config.generation, executableSha256: config.executableSha256 };
  const stream = new Socket({ fd: 4, readable: true, writable: true });
  const producer = new CarrierProducer(stream, { attemptId: config.attemptId, channelId: config.channelId, identity, operatorIdentity: config.operatorIdentity });
  await producer.start(config.observerSha256); return producer;
}
const usedOperatorEndpoints = new WeakSet<Duplex>();
export function prepareObservation(options: StudioSpawnObservationOptions): {
  readonly argv: readonly string[];
  verifyStartup(startup: { readonly execArgv: readonly string[]; readonly nodeOptions: string | null }): void;
  attach(child: ChildProcess): StudioObservationSession;
} {
  requireThat(process.platform === "linux", "OS birth sampler unsupported");
  requireThat(typeof options.connect === "function" && typeof options.onObservation === "function" && typeof options.onFailure === "function", "operator callbacks required");
  const config: Bootstrap = { attemptId: options.attemptId, channelId: randomBytes(32).toString("hex"), generation: options.generation,
    executableSha256: options.executableSha256, observerSha256: options.observerSha256, operatorIdentity: options.operatorIdentity };
  bootstrap(config);
  const serialized = JSON.stringify(config); const snapshot = decodeJson(Buffer.from(serialized)); bootstrap(snapshot); freeze(snapshot);
  let attached = false;
  return { argv: Object.freeze([FLAG, serialized]), verifyStartup(startup) {
    // A preload/custom loader could import user/config code before worker-main's START barrier.
    // Do not parse permissive NODE_OPTIONS or guess which third-party loader is safe. Default-mode
    // flags are untouched; observation mode refuses unreviewed pre-entry execution instead.
    requireThat(startup.nodeOptions === "", "pre-import NODE_OPTIONS unsupported or ambiguous");
    const inert = new Set(["--enable-source-maps", "--no-warnings", "--experimental-strip-types", "--no-experimental-strip-types"]);
    for (let i = 0; i < startup.execArgv.length; i++) {
      const flag = startup.execArgv[i]!;
      if (inert.has(flag) || /^--inspect=127\.0\.0\.1:[0-9]+$/.test(flag) || /^--conditions=[A-Za-z0-9_-]+$/.test(flag)) continue;
      if (flag === "--conditions" && /^[A-Za-z0-9_-]+$/.test(startup.execArgv[i + 1] ?? "")) { i++; continue; }
      throw refusal("pre-import worker flags unsupported");
    }
  }, attach(child) {
    requireThat(!attached, "endpoint already attached"); attached = true; return new ParentObservation(child, snapshot, options);
  } };
}

class ParentObservation implements StudioObservationSession {
  private readonly readyWait = deferred<void>();
  private readonly failedWait = deferred<never>();
  private readonly closedWait = deferred<void>();
  readonly ready = this.readyWait.promise;
  readonly failed = this.failedWait.promise;
  readonly closed = this.closedWait.promise;
  private ledger: CarrierLedger | undefined;
  private worker: Duplex | undefined;
  private operator: Duplex | undefined;
  private upstream: SerialWriter | undefined;
  private downstream: SerialWriter | undefined;
  private workerEnded = false;
  private operatorEnded = false;
  private closing = false;
  private closedCleanly = false;
  private failure: Error | undefined;
  private readonly startupTimer: ReturnType<typeof setTimeout>;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  get complete(): boolean { return this.closedCleanly && this.failure === undefined; }
  constructor(private readonly child: ChildProcess, private readonly config: Bootstrap, private readonly options: StudioObservationOptions) {
    this.startupTimer = setTimeout(() => this.abort(refusal("startup binding/START/ack/return timeout")), DEADLINE);
    child.once("error", () => this.abort(refusal("worker process error")));
    child.once("exit", (code, signal) => {
      if (code !== 0 || signal !== null || !this.complete) this.abort(refusal("worker crash or incomplete transport"));
    });
    const stream = child.stdio[4];
    if (!(stream instanceof Duplex)) { this.abort(refusal("missing distinct descriptor 4")); return; }
    this.worker = stream; stream.pause();
    // Handle failures even while independent birth enrollment is pending. Do not consume reports yet.
    stream.on("error", () => this.abort(refusal("worker descriptor error")));
    stream.on("close", () => { if (!this.workerEnded) this.abort(refusal("worker descriptor disconnected")); });
    void this.bind().catch(() => this.abort(refusal("operator binding refused")));
  }
  private async bind(): Promise<void> {
    const bound = await this.options.connect(this.child, this.config);
    requireThat(bound.stream instanceof Duplex && !usedOperatorEndpoints.has(bound.stream), "per-process operator endpoint required");
    usedOperatorEndpoints.add(bound.stream);
    if (this.failure !== undefined) { bound.stream.destroy(); return; }
    this.operator = bound.stream;
    this.operator.on("error", () => this.abort(refusal("operator descriptor error")));
    checkIdentity(bound.identity);
    requireThat(bound.identity.role === "worker" && bound.identity.pid === this.child.pid && bound.identity.ppid === process.pid &&
      bound.identity.generation === this.config.generation && bound.identity.executableSha256 === this.config.executableSha256, "independent child identity join");
    // Copy before untrusted bytes can arrive; changing the callback's object later grants no authority.
    const identity = freeze({ ...bound.identity });
    const ledger = new CarrierLedger({ attemptId: this.config.attemptId, channelId: this.config.channelId, identity, operatorIdentity: this.config.operatorIdentity });
    this.ledger = ledger;
    void ledger.failed.catch((error: Error) => this.abort(error));
    void ledger.ready.then(() => { clearTimeout(this.startupTimer); this.readyWait.resolve(undefined); }, (error: Error) => this.abort(error));
    void ledger.terminal.then(() => {
      if (!this.complete && this.failure === undefined && this.closeTimer === undefined)
        this.closeTimer = setTimeout(() => this.abort(refusal("terminal close timeout")), DEADLINE);
    }, () => undefined);
    const worker = this.worker!; const operator = this.operator;
    this.upstream = new SerialWriter(operator, (error) => this.abort(error));
    this.downstream = new SerialWriter(worker, (error) => this.abort(error));
    const producerDecoder = new CarrierDecoder(); const operatorDecoder = new CarrierDecoder();
    worker.on("data", (chunk: Buffer) => {
      try { producerDecoder.push(chunk, ({ record, bytes }) => {
        if (record.kind === "START") requireThat(record.payload.observerSha256 === this.config.observerSha256, "START observer digest join");
        void ledger.add(record, bytes.length).catch((error: Error) => this.abort(error));
        this.upstream!.write(bytes, () => ledger.written(record.sequence));
      }); } catch { this.abort(refusal("worker frame/queue refused")); }
    });
    operator.on("data", (chunk: Buffer) => {
      try { operatorDecoder.push(chunk, ({ record, bytes }) => {
        ledger.receive(record);
        if (record.kind === "OBSERVATION_RETURN") {
          const result: unknown = this.options.onObservation(record);
          requireThat(result === undefined, "driver reducer must be synchronous and return void");
        }
        this.downstream!.write(bytes);
      }); } catch { this.abort(refusal("operator frame/return/queue refused")); }
    });
    worker.on("end", () => {
      try { producerDecoder.finish(); ledger.finishInput(); this.workerEnded = true; this.beginClose(); }
      catch { this.abort(refusal("worker disconnect before END/ack/return")); }
    });
    operator.on("end", () => {
      try { operatorDecoder.finish(); ledger.finishInput(); this.operatorEnded = true; this.beginClose(); }
      catch { this.abort(refusal("operator disconnect before END/ack/return")); }
    });
    operator.on("close", () => { if (!this.operatorEnded) this.abort(refusal("operator descriptor disconnected")); });
    worker.on("finish", () => this.finishClose()); operator.on("finish", () => this.finishClose());
    requireThat(!worker.destroyed && !operator.destroyed && !worker.readableEnded && !operator.readableEnded, "endpoint already ended");
    worker.resume(); operator.resume();
  }
  private beginClose(): void {
    if (!this.closing) {
      this.closing = true;
      if (this.closeTimer === undefined) this.closeTimer = setTimeout(() => this.abort(refusal("terminal close timeout")), DEADLINE);
      void Promise.all([this.upstream!.drain(), this.downstream!.drain()]).then(() => {
        if (this.failure !== undefined) return;
        this.worker!.end(); this.operator!.end(); this.finishClose();
      }, () => this.abort(refusal("terminal flush failed")));
    }
    this.finishClose();
  }
  private finishClose(): void {
    if (this.failure !== undefined || !this.workerEnded || !this.operatorEnded ||
        !this.worker?.writableFinished || !this.operator?.writableFinished) return;
    clearTimeout(this.closeTimer); this.closedCleanly = true; this.closedWait.resolve(undefined);
  }
  abort(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error; clearTimeout(this.startupTimer); clearTimeout(this.closeTimer);
    this.ledger?.abort(error); this.upstream?.abort(error); this.downstream?.abort(error);
    this.worker?.destroy(); this.operator?.destroy();
    this.readyWait.reject(error); this.failedWait.reject(error); this.closedWait.reject(error);
    try { this.options.onFailure(error); } catch { /* A reducer exception cannot erase the sticky refusal. */ }
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
  }
}
