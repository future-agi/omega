// J06 product controls. These are source-delivered tests, not a runtime/custody receipt.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Duplex } from "node:stream";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { StudioWorkerHost } from "./host.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CarrierDecoder, CarrierLedger, CarrierProducer, encodeCarrierFrame, parseCarrierPayload,
  prepareObservation, type CarrierEnvelope, type CarrierIdentity, type CarrierBinding,
  type StudioObservationOptions
} from "./observation-carrier.js";
import { findStudioWorkerEntry, spawnStudioWorker } from "./spawn.js";
import { StudioIpc } from "./ipc.js";

const digest = "a".repeat(64);
const identity: CarrierIdentity = { role: "worker", pid: 101, ppid: 100, osBirth: "boot:123", generation: 1, executableSha256: digest };
const operator: CarrierIdentity = { role: "operator", pid: 90, ppid: 1, osBirth: "boot:99", generation: 0, executableSha256: digest };
const binding: CarrierBinding = { attemptId: "attempt-1", channelId: "channel-1", identity, operatorIdentity: operator };
const start = (): CarrierEnvelope => ({ schema: "j06-carrier/v1", kind: "START", attemptId: binding.attemptId,
  channelId: binding.channelId, identity: { ...identity }, sequence: 1, payload: { observerSha256: digest, beforeUserConfigImport: true } });
const data = (sequence: number): CarrierEnvelope => ({ ...start(), kind: "NAMES", sequence, payload: { names: ["PATH"] } });
const end = (sequence: number): CarrierEnvelope => ({ ...start(), kind: "END", sequence, payload: { lastDataSequence: sequence - 1 } });
function reply(source: CarrierEnvelope, sequence: number, kind: "ACK" | "OBSERVATION_RETURN", ordinal = source.sequence): CarrierEnvelope {
  return { ...source, identity: { ...operator }, kind, sequence,
    payload: { sourceChannelId: source.channelId, sourceSequence: source.sequence, custodyOrdinal: ordinal,
      ...(kind === "ACK" ? {} : { observationKind: source.kind, observation: source.payload }) } };
}
function frameBytes(text: string | Buffer): Buffer {
  const body = typeof text === "string" ? Buffer.from(text) : text;
  const header = Buffer.alloc(4); header.writeUInt32BE(body.length); return Buffer.concat([header, body]);
}
function decode(bytes: Buffer): CarrierEnvelope[] {
  const seen: CarrierEnvelope[] = []; const decoder = new CarrierDecoder();
  decoder.push(bytes, (frame) => seen.push(frame.record)); decoder.finish(); return seen;
}
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); vi.useRealTimers(); });
function ledger(b: CarrierBinding = binding): CarrierLedger {
  const result = new CarrierLedger(b); cleanup.push(() => result.abort(new Error("test cleanup"))); return result;
}
function add(l: CarrierLedger, record: CarrierEnvelope): Promise<void> {
  const done = l.add(record, encodeCarrierFrame(record).length); void done.catch(() => undefined);
  l.written(record.sequence); return done;
}
function acknowledged(l: CarrierLedger, source: CarrierEnvelope, firstSequence: number): void {
  l.receive(reply(source, firstSequence, "ACK")); l.receive(reply(source, firstSequence + 1, "OBSERVATION_RETURN"));
}
async function started(l: CarrierLedger): Promise<void> { const done = add(l, start()); acknowledged(l, start(), 1); await done; }

// Each rejected frame has a valid control alongside it; an unconditional refusal cannot satisfy this suite.
describe("strict carrier framing and schema", () => {
  it("accepts split/coalesced frames and the complete fixed payload vocabulary", () => {
    const records: CarrierEnvelope[] = [start(), data(2), { ...data(3), kind: "LOAD_RETURNED", payload: { artifactSha256: digest, factoryMapId: "factory-1", evaluated: null } },
      { ...data(4), kind: "FIXTURE_SELECTION", payload: { runId: "run-1", providerId: "j06-scripted" } },
      { ...data(5), kind: "FIXTURE_INVOCATION", payload: { runId: "run-1", providerId: "j06-scripted", method: "generate" } }, end(6)];
    const raw = Buffer.concat(records.map(encodeCarrierFrame)); const seen: CarrierEnvelope[] = []; const decoder = new CarrierDecoder();
    for (let i = 0; i < raw.length; i += 7) decoder.push(raw.subarray(i, i + 7), (frame) => seen.push(frame.record));
    decoder.finish(); expect(seen).toEqual(records);
  });
  it("unknown-schema-field", () => {
    const raw = { ...start(), extra: true }; expect(() => decode(frameBytes(JSON.stringify(raw)))).toThrow(/schema/);
    expect(() => decode(frameBytes(JSON.stringify({ ...start(), payload: { ...start().payload, extra: true } })))).toThrow(/schema/);
  });
  it("duplicate-json-key, including escaped aliases and nested keys", () => {
    for (const text of [JSON.stringify(start()).replace('"kind":"START"', '"kind":"START","kind":"END"'),
      JSON.stringify(start()).replace('"pid":101', '"pid":101,"p\\u0069d":101')]) expect(() => decode(frameBytes(text))).toThrow(/duplicate/);
  });
  it("nonfinite-or-overflow-number", () => {
    for (const number of ["1e999", "NaN", "Infinity", "9007199254740993"]) {
      expect(() => decode(frameBytes(JSON.stringify(start()).replace('"sequence":1', `"sequence":${number}`)))).toThrow();
    }
    expect(() => encodeCarrierFrame({ ...start(), sequence: Infinity })).toThrow();
  });
  it("invalid-utf8 and invalid Unicode escapes", () => {
    expect(() => decode(frameBytes(Buffer.from([0xc0, 0xaf])))).toThrow(/invalid utf8/);
    // Replacement decoding would leave valid JSON AND a schema-valid free-text field. Reject
    // specifically at UTF-8 decoding, not because the sample happens to be malformed JSON.
    for (const field of ["attemptId", "factoryMapId"] as const) {
      const source: CarrierEnvelope = field === "attemptId" ? { ...start(), attemptId: "BYTE_MARKER" } :
        { ...data(2), kind: "LOAD_RETURNED", payload: { artifactSha256: digest, factoryMapId: "BYTE_MARKER", evaluated: null } };
      const [prefix, suffix] = JSON.stringify(source).split("BYTE_MARKER");
      for (const malformed of [[0xc0, 0xaf], [0x80], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80]]) {
        const body = Buffer.concat([Buffer.from(prefix!), Buffer.from(malformed), Buffer.from(suffix!)]);
        const framed = frameBytes(body); expect(framed.readUInt32BE()).toBe(body.length);
        expect(() => decode(framed)).toThrow(/Studio observation: invalid utf8/);
        // The otherwise-identical replacement-string envelope is accepted: this control detects
        // removing fatal:true instead of relying on a downstream syntax/schema rejection.
        expect(decode(frameBytes(body.toString("utf8")))).toHaveLength(1);
      }
      const valid = JSON.stringify(source).replace("BYTE_MARKER", "café-工-😀");
      expect(decode(frameBytes(valid))).toEqual([JSON.parse(valid)]);
    }
    expect(() => decode(frameBytes(JSON.stringify(start()).replace('"attempt-1"', '"\\ud800"')))).toThrow(/unicode/);
    expect(() => parseCarrierPayload(Buffer.from('\ufeff' + JSON.stringify(start())))).toThrow();
  });
  it("oversize-frame", () => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(1048577); expect(() => decode(bytes)).toThrow(/length/); });
  it("zero-length-frame", () => { expect(() => decode(Buffer.alloc(4))).toThrow(/length/); });
  it("truncated-header", () => { expect(() => decode(Buffer.from([0, 0, 1]))).toThrow(/truncated/); });
  it("truncated-payload", () => { expect(() => decode(encodeCarrierFrame(start()).subarray(0, -1))).toThrow(/truncated/); });
  it("multiwriter-interleaving", () => {
    const one = encodeCarrierFrame(start()); const two = encodeCarrierFrame(data(2));
    expect(() => decode(Buffer.concat([one.subarray(0, 15), two, one.subarray(15)]))).toThrow();
  });
  it("refuses evaluated claims, non-fixture providers, values in NAMES and producer ACKs", () => {
    for (const record of [{ ...data(2), payload: { names: ["TOKEN=value"] } },
      { ...data(2), kind: "LOAD_RETURNED", payload: { artifactSha256: digest, factoryMapId: "x", evaluated: true } },
      { ...data(2), kind: "FIXTURE_SELECTION", payload: { runId: "r", providerId: "other" } }]) {
      expect(() => encodeCarrierFrame(record as CarrierEnvelope)).toThrow();
    }
    expect(() => ledger().add(reply(start(), 1, "ACK"), 100)).toThrow(/direction/);
  });
});

describe("identity, bounded pending records and terminal joins", () => {
  it.each([
    ["reused-pid-wrong-os-birth", { osBirth: "boot:reused" }],
    ["wrong-parent-or-generation", { ppid: 999 }],
    ["wrong-generation", { generation: 2 }],
    ["unexpected-process", { pid: 999 }],
    ["wrong-executable-digest", { executableSha256: "b".repeat(64) }],
    ["wrong-role", { role: "server" }]
  ])("%s", (_name, change) => { expect(() => add(ledger(), { ...start(), identity: { ...identity, ...change } })).toThrow(/identity/); });
  it("joins attempt and channel independently of pid", () => {
    expect(() => add(ledger(), { ...start(), attemptId: "other" })).toThrow(/identity/);
    expect(() => add(ledger(), { ...start(), channelId: "other" })).toThrow(/identity/);
  });
  it("missing-first-worker-start", async () => {
    vi.useFakeTimers(); const l = ledger(); const rejected = expect(l.ready).rejects.toThrow(/startup/);
    await vi.advanceTimersByTimeAsync(5001); await rejected;
  });
  it("missing-reload-start", async () => {
    vi.useFakeTimers(); const first = ledger(); await started(first);
    const second = ledger({ ...binding, channelId: "reload-2", identity: { ...identity, generation: 2 } });
    const rejected = expect(second.ready).rejects.toThrow(/startup/); await vi.advanceTimersByTimeAsync(5001); await rejected;
    expect(first.complete).toBe(false);
  });
  it("user-config-import-before-ack", async () => {
    const l = ledger(); let imported = false; const gate = l.ready.then(() => { imported = true; });
    add(l, start()); await Promise.resolve(); expect(imported).toBe(false);
    l.receive(reply(start(), 1, "ACK")); await Promise.resolve(); expect(imported).toBe(false);
    l.receive(reply(start(), 2, "OBSERVATION_RETURN")); await gate; expect(imported).toBe(true);
    const beforeAck = ledger(); add(beforeAck, start()); expect(() => add(beforeAck, data(2))).toThrow(/START/);
  });
  it("sequence-duplicate", async () => { const l = ledger(); await started(l); add(l, data(2)); expect(() => add(l, data(2))).toThrow(/sequence/); });
  it("sequence-gap", async () => { const l = ledger(); await started(l); expect(() => add(l, data(3))).toThrow(/sequence/); });
  it("queue-overflow bounds frames BEFORE enqueue", async () => {
    const l = ledger(); await started(l); for (let n = 2; n <= 17; n++) add(l, data(n));
    expect(l.pendingFrames).toBe(16); expect(() => add(l, data(18))).toThrow(/overflow/); expect(l.pendingFrames).toBe(16);
  });
  it("queue-overflow bounds bytes BEFORE enqueue", async () => {
    const l = ledger(); await started(l);
    const large = (sequence: number) => ({ ...data(sequence), kind: "LOAD_RETURNED" as const,
      payload: { artifactSha256: digest, factoryMapId: "x".repeat(800000), evaluated: null } });
    add(l, large(2)); add(l, large(3)); expect(() => add(l, large(4))).toThrow(/overflow/); expect(l.pendingFrames).toBe(2);
  });
  it("ack-timeout", async () => {
    vi.useFakeTimers(); const l = ledger(); await started(l); const pending = add(l, data(2));
    const rejected = expect(pending).rejects.toThrow(/ack/); await vi.advanceTimersByTimeAsync(5001); await rejected;
  });
  it("disconnect-before-end", async () => { const l = ledger(); await started(l); expect(() => l.finishInput()).toThrow(/END/); });
  it("missing-terminal-ack", async () => {
    vi.useFakeTimers(); const l = ledger(); await started(l); const pending = add(l, end(2));
    const rejected = expect(pending).rejects.toThrow(/ack/); await vi.advanceTimersByTimeAsync(5001); await rejected;
    expect(l.complete).toBe(false);
  });
  it("missing-observation-return-fails-oracle", async () => {
    vi.useFakeTimers(); const l = ledger(); await started(l); const pending = add(l, end(2)); l.receive(reply(end(2), 3, "ACK"));
    const rejected = expect(pending).rejects.toThrow(/ack|return/); await vi.advanceTimersByTimeAsync(5001); await rejected;
  });
  it("requires matching custody ordinal, exact observation and independent operator identity", async () => {
    for (const fault of ["ordinal", "observation", "identity"]) {
      const l = ledger(); await started(l); add(l, data(2)); l.receive(reply(data(2), 3, "ACK"));
      let bad = reply(data(2), 4, "OBSERVATION_RETURN");
      if (fault === "ordinal") bad = { ...bad, payload: { ...bad.payload, custodyOrdinal: 99 } };
      if (fault === "observation") bad = { ...bad, payload: { ...bad.payload, observation: { names: ["OTHER"] } } };
      if (fault === "identity") bad = { ...bad, identity: { ...operator, osBirth: "reused" } };
      expect(() => l.receive(bad)).toThrow();
    }
  });
  it("does not release capacity before the write callback; clean END succeeds", async () => {
    const l = ledger(); const pending = l.add(start(), encodeCarrierFrame(start()).length); acknowledged(l, start(), 1);
    expect(l.pendingFrames).toBe(1); l.written(1); await pending;
    const finished = add(l, end(2)); acknowledged(l, end(2), 3); await finished;
    expect(l.complete).toBe(true); expect(() => l.finishInput()).not.toThrow();
  });
});

// In-memory peers exercise the actual producer serializer, not a replacement implementation.
function pair(): [Duplex, Duplex] {
  let a!: Duplex; let b!: Duplex;
  a = new Duplex({ read() {}, write(chunk, _encoding, done) { b.push(Buffer.from(chunk)); done(); }, final(done) { b.push(null); done(); } });
  b = new Duplex({ read() {}, write(chunk, _encoding, done) { a.push(Buffer.from(chunk)); done(); }, final(done) { a.push(null); done(); } });
  cleanup.push(() => { a.destroy(); b.destroy(); }); return [a, b];
}
it("stdout-and-process-send-unused; producer serialized roundtrip", async () => {
  const [child, peer] = pair(); let sequence = 0; const decoder = new CarrierDecoder();
  peer.on("data", (chunk: Buffer) => decoder.push(chunk, ({ record }) => {
    peer.write(encodeCarrierFrame(reply(record, ++sequence, "ACK")));
    peer.write(encodeCarrierFrame(reply(record, ++sequence, "OBSERVATION_RETURN")));
  }));
  peer.on("end", () => peer.end());
  const producer = new CarrierProducer(child, binding); cleanup.push(() => producer.abort(new Error("cleanup")));
  const stdout = vi.spyOn(process.stdout, "write"); const send = process.send === undefined ? undefined : vi.spyOn(process, "send");
  try { await producer.start(digest); await producer.send("NAMES", { names: ["PATH"] }); await producer.finish();
    expect(stdout).not.toHaveBeenCalled(); if (send !== undefined) expect(send).not.toHaveBeenCalled();
  } finally { stdout.mockRestore(); send?.mockRestore(); }
});

const fixture = fileURLToPath(new URL("./observation-carrier.fixture.mjs", import.meta.url));
const fixtureTarget = { kind: "workflow" as const, modulePath: fixture, cwd: fileURLToPath(new URL(".", import.meta.url)) };
// B2 requires one live host generation for EVERY direct spawn, including package-local
// transport fixtures. The production parent still creates and validates the launch packet.
const spawnOptions = (): Parameters<typeof spawnStudioWorker>[0] => ({
  entry: fixture, target: fixtureTarget, typescript: { loader: "none", execArgv: [] }, timeoutMs: 8000,
  generationId: "1", signal: new AbortController().signal, sessionRevision: 0, env: observedEnv()
});
// Real-spawn controls fork the BUILT worker entry, as e2e/worker-grace.test.ts does: under vitest this module is
// source and src/worker holds no worker-main.js. Build @omega/studio before running them. A dist that is missing a
// production file or older than any production source refuses with a rebuild instruction instead of silently
// exercising another revision (mtime ordering only: it is not a content-provenance proof).
function builtWorkerEntry(): string {
  const src = fileURLToPath(new URL("../", import.meta.url)); const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
  const stale: string[] = [];
  const walk = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) { walk(file); continue; }
      if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.endsWith(".d.ts")) continue;
      const built = path.join(dist, path.relative(src, file)).replace(/\.ts$/, ".js");
      if (!existsSync(built) || statSync(built).mtimeMs < statSync(file).mtimeMs) stale.push(path.relative(src, file));
    }
  };
  walk(src);
  if (stale.length > 0) throw new Error(`Studio dist is missing or older than ${stale.length} production source file(s), first ${stale[0]}; rebuild @omega/studio before the real-worker controls.`);
  return findStudioWorkerEntry(new URL("../../dist/worker/spawn.js", import.meta.url).href);
}
// Observation refuses every pre-entry NODE_OPTIONS (verifyStartup), including the sign-in guard core's vitest setup
// hands to children (the gap core/vitest.setup.ts names) and a runner's heap flag. Observed children get this
// environment without it; default fixture starts use the same test-owned environment because B2
// also refuses preloads there. The "PREENTRY refusal stays asserted" controls below still prove refusal.
const observedEnv = (): NodeJS.ProcessEnv => { const env = { ...process.env }; delete env.NODE_OPTIONS; return env; };
it("default-mode-has-no-extra-descriptor", async () => {
  const worker = await spawnStudioWorker({ ...spawnOptions(), env: { ...observedEnv(), J06_OBSERVATION: "1" } }, () => undefined);
  try { expect((worker.project as unknown as { carrierFlag: boolean }).carrierFlag).toBe(false);
    expect(worker.child.stdio).toHaveLength(4); expect(worker.child.stdio[4]).toBeUndefined();
  } finally { worker.ipc.close(new Error("cleanup")); worker.child.kill(); }
});
it("fd3-unchanged-studio-ipc", async () => {
  const worker = await spawnStudioWorker(spawnOptions(), () => undefined);
  try { expect(worker.child.connected).toBe(true);
    expect((worker.project as unknown as { ipcProtocol: string }).ipcProtocol).toBe("omega-studio-ipc/1");
    expect(await worker.ipc.call("shutdown", {})).toEqual({ errors: [] });
  } finally { worker.ipc.close(new Error("cleanup")); worker.child.kill(); }
});
// Narrow unit scope only. memory-only-cli-handshake is KIT_SIDE/UNKNOWN, owned by
// j06-kit-r16-r1/writer/kit/retained-r15/studio-driver.mjs; no CLI persistence is exercised here.
it("IPC-only ready shape and no direct carrier sink spellings (not a CLI handshake control)", () => {
  const sent: unknown[] = []; const channel = { on() {}, off() {}, send(message: unknown, done?: (error: Error | null) => void) { sent.push(message); done?.(null); return true; } };
  const ipc = new StudioIpc<Record<string, readonly [unknown, unknown]>, Record<string, readonly [unknown, unknown]>, Record<string, unknown>, Record<string, unknown>>(channel);
  ipc.notify("ready", { pid: 1 }); expect(sent).toEqual([{ p: "omega-studio-ipc/1", t: "note", m: "ready", d: { pid: 1 } }]);
  ipc.close(new Error("cleanup"));
  const source = readFileSync(new URL("./observation-carrier.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/writeFile|appendFile|createWriteStream|process\.send|process\.stdout/);
});

// Real product fork controls are Linux-only because other OS birth samplers explicitly refuse.
// The synthetic operator is NOT evidence of fsync/custody or OS authentication.
function syntheticOperator(autoReply: boolean): StudioObservationOptions {
  let seq = 0;
  return { attemptId: "fork-attempt", observerSha256: digest, executableSha256: digest, operatorIdentity: operator,
    async connect(child, context) {
      const [relay, peer] = pair(); const decoder = new CarrierDecoder();
      peer.on("data", (chunk: Buffer) => decoder.push(chunk, ({ record }) => {
        if (!autoReply) return;
        peer.write(encodeCarrierFrame(reply(record, ++seq, "ACK")));
        peer.write(encodeCarrierFrame(reply(record, ++seq, "OBSERVATION_RETURN")));
      }));
      peer.on("end", () => peer.end());
      const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8"); const birth = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]!;
      return { identity: { role: "worker", pid: child.pid!, ppid: process.pid, generation: context.generation,
        executableSha256: digest, osBirth: `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${birth}` }, stream: relay };
    }, onObservation() {}, onFailure() {} };
}
describe.skipIf(process.platform !== "linux")("real observed worker spawn", () => {
  it("holds the REAL worker-main import path until START acknowledgement", async () => {
    const promise = spawnStudioWorker({ ...spawnOptions(), entry: builtWorkerEntry(), env: observedEnv(),
      observation: { ...syntheticOperator(false), generation: 1 } }, (ipc) => ipc.handle("secrets", () => null));
    // The same workflow throws J06UserConfigImportedError when imported; a pre-ACK import must NOT win this race.
    await expect(promise).rejects.toThrow(/observation.*(startup|ack|return)/i);
  }, 12000);
  it("positive control reaches the same user/config import after a joined START", async () => {
    const worker = await spawnStudioWorker({ ...spawnOptions(), entry: builtWorkerEntry(), env: observedEnv(),
      observation: { ...syntheticOperator(true), generation: 1 } }, (ipc) => ipc.handle("secrets", () => null));
    try { expect(JSON.stringify(worker.project.entries)).toContain("J06UserConfigImportedError");
      await worker.ipc.call("shutdown", {});
    } finally { worker.ipc.close(new Error("cleanup")); if (worker.child.connected) worker.child.disconnect(); }
  }, 12000);
  it("worker-crash-is-not-changed-server", async () => {
    const onFailure = vi.fn(); const serverPid = process.pid;
    const worker = await spawnStudioWorker({ ...spawnOptions(), env: observedEnv(), observation: { ...syntheticOperator(true), onFailure, generation: 1 } }, () => undefined);
    const failed = expect(worker.observation!.failed).rejects.toThrow(/observation/);
    worker.child.kill("SIGKILL"); await failed; expect(onFailure).toHaveBeenCalled(); expect(process.pid).toBe(serverPid);
    worker.ipc.close(new Error("cleanup"));
  }, 12000);
});
describe.skipIf(process.platform !== "linux")("PREENTRY refusal stays asserted", () => {
  it("verifyStartup refuses NODE_OPTIONS, ambiguous duplicates and preload flags; only the inert allowlist passes", () => {
    const plan = prepareObservation({ ...syntheticOperator(true), generation: 1 });
    expect(() => plan.verifyStartup({ execArgv: [], nodeOptions: "--max-old-space-size=64" })).toThrow(/pre-import NODE_OPTIONS unsupported or ambiguous/);
    expect(() => plan.verifyStartup({ execArgv: [], nodeOptions: null })).toThrow(/pre-import NODE_OPTIONS unsupported or ambiguous/);
    for (const flags of [["--import", "x"], ["--require", "x"], ["--loader", "x"], ["--inspect=0.0.0.0:9229"], ["--conditions", "a b"]]) {
      expect(() => plan.verifyStartup({ execArgv: flags, nodeOptions: "" })).toThrow(/pre-import worker flags unsupported/);
    }
    expect(() => plan.verifyStartup({ execArgv: ["--enable-source-maps", "--no-warnings", "--conditions", "dev", "--conditions=x", "--inspect=127.0.0.1:0"], nodeOptions: "" })).not.toThrow();
  });
  it("a real observed spawn with NODE_OPTIONS or a preload flag refuses before fork", async () => {
    const prepared = vi.fn();
    await expect(spawnStudioWorker({ ...spawnOptions(), env: { ...observedEnv(), NODE_OPTIONS: "--max-old-space-size=64" },
      observation: { ...syntheticOperator(true), generation: 1 } }, prepared)).rejects.toThrow(/pre-import NODE_OPTIONS unsupported or ambiguous/);
    await expect(spawnStudioWorker({ ...spawnOptions(), env: observedEnv(), execArgv: ["--import", "data:text/javascript,0"],
      observation: { ...syntheticOperator(true), generation: 1 } }, prepared)).rejects.toThrow(/pre-import worker flags unsupported/);
    // spawnStudioWorker calls prepare only after forkOwnScript (spawn.ts), so no child was forked.
    expect(prepared).not.toHaveBeenCalled();
  }, 12000);
});
// Deterministic endpoint scheduling. Only Duplex.write/callback/drain delivery is controlled;
// all framing, pending accounting, serialization and refusal logic is the production code.
function stalledEndpoint() {
  const stream = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  const writes: { bytes: Buffer; callback: (error?: Error | null) => void }[] = [];
  const control = { stream, writes, writable: false, automaticCallback: false,
    incoming(record: CarrierEnvelope) { stream.emit("data", encodeCarrierFrame(record)); },
    callback(index: number) { writes[index]!.callback(); },
    drain() { stream.emit("drain"); } };
  stream.write = ((chunk: Uint8Array | string, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
    const done = typeof encoding === "function" ? encoding : callback;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : Buffer.from(chunk);
    writes.push({ bytes, callback: done ?? (() => undefined) });
    if (control.automaticCallback) done?.();
    return control.writable;
  }) as Duplex["write"];
  cleanup.push(() => stream.destroy()); return control;
}
async function microtasks(): Promise<void> { for (let i = 0; i < 12; i++) await Promise.resolve(); }
function watched<T>(promise: Promise<T>) {
  const result: { state: "pending" | "fulfilled" | "rejected"; error?: unknown } = { state: "pending" };
  void promise.then(() => { result.state = "fulfilled"; }, (error: unknown) => { result.state = "rejected"; result.error = error; });
  return result;
}
function producerPeer() {
  const endpoint = stalledEndpoint(); const producer = new CarrierProducer(endpoint.stream, binding);
  cleanup.push(() => producer.abort(new Error("test cleanup")));
  const acknowledge = (record: CarrierEnvelope) => {
    endpoint.incoming(reply(record, record.sequence * 2 - 1, "ACK"));
    endpoint.incoming(reply(record, record.sequence * 2, "OBSERVATION_RETURN"));
  };
  return { endpoint, producer, acknowledge };
}
async function startProducer(peer: ReturnType<typeof producerPeer>): Promise<void> {
  const pending = peer.producer.start(digest); peer.acknowledge(start());
  peer.endpoint.callback(0); peer.endpoint.drain(); await pending; await microtasks();
}

describe("real producer serializer under stalled writes", () => {
  it("counts an in-flight write until BOTH callback and drain, even after ACK/return", async () => {
    vi.useFakeTimers(); const p = producerPeer(); const pending = p.producer.start(digest); const state = watched(pending);
    p.acknowledge(start()); await microtasks(); expect(state.state).toBe("pending");
    p.endpoint.callback(0); await microtasks(); expect(state.state).toBe("pending");
    p.endpoint.drain(); await pending; expect(state.state).toBe("fulfilled");
    const second = p.producer.send("NAMES", { names: ["PATH"] }); const secondState = watched(second);
    await microtasks(); p.acknowledge(data(2)); p.endpoint.drain(); await microtasks();
    expect(secondState.state).toBe("pending"); // Drain-before-callback is also not completion.
    p.endpoint.callback(1); await second; expect(secondState.state).toBe("fulfilled");
  });
  it.each(["frames", "bytes"] as const)("producer bounds %s including the active write before accepting overflow", async (bound) => {
    vi.useFakeTimers(); const p = producerPeer(); await startProducer(p);
    const count = bound === "frames" ? 16 : 2;
    const send = () => bound === "frames" ? p.producer.send("NAMES", { names: ["PATH"] }) :
      p.producer.send("LOAD_RETURNED", { artifactSha256: digest, factoryMapId: "x".repeat(800000), evaluated: null });
    const pending = Array.from({ length: count }, () => send()); const states = pending.map(watched);
    await microtasks(); expect(p.endpoint.writes).toHaveLength(2); // START plus ONE in-flight data write.
    expect(states.every((s) => s.state === "pending")).toBe(true);
    const failed = watched(p.producer.failed); await expect(send()).rejects.toThrow(/frame\/queue refused/);
    await microtasks(); expect(failed.state).toBe("rejected"); expect(states.every((s) => s.state === "rejected")).toBe(true);
    const failure = failed.error;
    await expect(send()).rejects.toBe(failure);
    p.endpoint.callback(1); p.endpoint.drain(); await microtasks();
    expect(p.endpoint.writes).toHaveLength(2); // Overflow/late callbacks cannot flush queued records.
    expect(p.producer.complete).toBe(false);
  });
  it("producer stalled write deadline is sticky after late callback/drain", async () => {
    vi.useFakeTimers(); const p = producerPeer(); await startProducer(p);
    const send = p.producer.send("NAMES", { names: ["PATH"] }); const state = watched(send); const failed = watched(p.producer.failed);
    p.acknowledge(data(2)); p.endpoint.callback(1); await microtasks(); expect(state.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(4999); expect(state.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(2); expect(state.state).toBe("rejected"); expect(failed.state).toBe("rejected");
    await expect(send).rejects.toThrow(/timeout/); p.endpoint.drain(); await microtasks();
    await expect(p.producer.send("NAMES", { names: ["PATH"] })).rejects.toBe(failed.error);
    expect(p.endpoint.writes).toHaveLength(2);
  });
});

let syntheticPid = 10000;
async function relayPeer(shared?: ReturnType<typeof stalledEndpoint>) {
  const worker = stalledEndpoint(); const upstream = shared ?? stalledEndpoint();
  upstream.writable = true; upstream.automaticCallback = true;
  const child = Object.assign(new EventEmitter(), { pid: ++syntheticPid, exitCode: null, signalCode: null,
    stdio: [null, null, null, null, worker.stream], kill: vi.fn(() => true) }) as unknown as ChildProcess;
  let joined!: CarrierBinding; const onFailure = vi.fn(); const observations: CarrierEnvelope[] = [];
  const plan = prepareObservation({ attemptId: "relay-attempt", generation: 1, observerSha256: digest,
    executableSha256: digest, operatorIdentity: operator,
    async connect(_child, request) {
      joined = { attemptId: request.attemptId, channelId: request.channelId, operatorIdentity: operator,
        identity: { ...identity, pid: child.pid!, ppid: process.pid, generation: request.generation } };
      return { identity: joined.identity, stream: upstream.stream };
    }, onObservation(record) { observations.push(record); }, onFailure });
  const session = plan.attach(child); cleanup.push(() => session.abort(new Error("test cleanup")));
  await microtasks();
  const source = (record: CarrierEnvelope): CarrierEnvelope => ({ ...record, attemptId: joined.attemptId,
    channelId: joined.channelId, identity: joined.identity });
  const send = async (record: CarrierEnvelope) => { worker.incoming(source(record)); await microtasks(); };
  const acknowledge = (record: CarrierEnvelope) => {
    upstream.incoming(reply(source(record), record.sequence * 2 - 1, "ACK"));
    upstream.incoming(reply(source(record), record.sequence * 2, "OBSERVATION_RETURN"));
  };
  return { worker, upstream, child, session, onFailure, observations, source, send, acknowledge };
}
async function startRelay(p: Awaited<ReturnType<typeof relayPeer>>): Promise<void> {
  await p.send(start()); p.acknowledge(start()); await p.session.ready; await microtasks();
}

describe.skipIf(process.platform !== "linux")("real parent attach/relay under deterministic stalls", () => {
  it("downstream callback-before-drain does not advance the second writer job", async () => {
    vi.useFakeTimers(); const p = await relayPeer(); await startRelay(p);
    expect(p.worker.writes).toHaveLength(1); expect(decode(p.worker.writes[0]!.bytes)[0]!.kind).toBe("ACK");
    p.worker.callback(0); await microtasks(); expect(p.worker.writes).toHaveLength(1);
    p.worker.drain(); await microtasks(); expect(p.worker.writes).toHaveLength(2);
    expect(decode(p.worker.writes[1]!.bytes)[0]!.kind).toBe("OBSERVATION_RETURN");
    p.worker.drain(); await microtasks(); // Drain alone must not advance either.
    p.worker.callback(1); await microtasks(); await vi.advanceTimersByTimeAsync(5001);
    expect(p.onFailure).not.toHaveBeenCalled(); // Positive: a fully drained writer has no deadline left.
  });
  it.each(["frames", "bytes"] as const)("parent downstream bounds %s independently of the ledger", async (bound) => {
    vi.useFakeTimers(); const p = await relayPeer(); await startRelay(p);
    const failed = watched(p.session.failed);
    // START has two downstream jobs. Each next ACK/return clears the parent ledger, but the
    // downstream writer remains stalled. Thus only SerialWriter can reject this queue overflow.
    const count = bound === "frames" ? 7 : 2;
    const record = (n: number): CarrierEnvelope => bound === "frames" ? data(n) :
      { ...data(n), kind: "LOAD_RETURNED", payload: { artifactSha256: digest, factoryMapId: "x".repeat(800000), evaluated: null } };
    for (let i = 0; i < count; i++) { await p.send(record(i + 2)); p.acknowledge(record(i + 2)); await microtasks(); }
    expect(p.onFailure).not.toHaveBeenCalled(); expect(failed.state).toBe("pending");
    expect(p.worker.writes).toHaveLength(1); // Includes the active frame in the queue bound.
    await p.send(record(count + 2)); p.acknowledge(record(count + 2)); await microtasks();
    expect(p.onFailure).toHaveBeenCalledTimes(1);
    await expect(p.session.failed).rejects.toThrow(/operator frame\/return\/queue refused/);
    const failure = failed.error; expect(p.session.complete).toBe(false);
    p.worker.callback(0); p.worker.drain(); await microtasks(); expect(p.worker.writes).toHaveLength(1);
    p.session.abort(new Error("later failure")); await expect(p.session.failed).rejects.toBe(failure);
    expect(p.onFailure).toHaveBeenCalledTimes(1);
  });
  it.each(["frames", "bytes"] as const)("parent upstream bounds %s with the in-flight write included", async (bound) => {
    vi.useFakeTimers(); const p = await relayPeer(); await startRelay(p);
    // Drain START responses before stalling the opposite direction.
    p.worker.callback(0); p.worker.drain(); await microtasks(); p.worker.callback(1); p.worker.drain(); await microtasks();
    p.upstream.automaticCallback = false; p.upstream.writable = false;
    const count = bound === "frames" ? 16 : 2;
    const record = (n: number): CarrierEnvelope => bound === "frames" ? data(n) :
      { ...data(n), kind: "LOAD_RETURNED", payload: { artifactSha256: digest, factoryMapId: "x".repeat(800000), evaluated: null } };
    for (let i = 0; i < count; i++) await p.send(record(i + 2));
    expect(p.onFailure).not.toHaveBeenCalled(); expect(p.upstream.writes).toHaveLength(2);
    await p.send(record(count + 2)); await expect(p.session.failed).rejects.toThrow(/worker frame\/queue refused/);
    p.upstream.callback(1); p.upstream.drain(); await microtasks(); expect(p.upstream.writes).toHaveLength(2);
    expect(p.onFailure).toHaveBeenCalledTimes(1);
  });
  it("parent backpressure timeout survives ACK/return, callback and late drain", async () => {
    vi.useFakeTimers(); const p = await relayPeer(); await startRelay(p); const failed = watched(p.session.failed);
    p.worker.callback(0); await microtasks(); await vi.advanceTimersByTimeAsync(4999);
    expect(failed.state).toBe("pending"); await vi.advanceTimersByTimeAsync(2);
    await expect(p.session.failed).rejects.toThrow(/backpressure timeout/); const failure = failed.error;
    p.worker.drain(); await microtasks(); expect(p.worker.writes).toHaveLength(1);
    p.session.abort(new Error("not the first refusal")); await expect(p.session.failed).rejects.toBe(failure);
    expect(p.onFailure).toHaveBeenCalledTimes(1); expect(p.child.kill).toHaveBeenCalledTimes(1);
  });
  it("refuses the same operator endpoint on a second attachment; distinct endpoints succeed", async () => {
    vi.useFakeTimers(); const first = await relayPeer(); await startRelay(first);
    const reused = await relayPeer(first.upstream);
    await expect(reused.session.ready).rejects.toThrow(/operator binding refused/);
    expect(reused.onFailure).toHaveBeenCalledTimes(1); expect(first.onFailure).not.toHaveBeenCalled();
    expect(first.upstream.stream.destroyed).toBe(false);
    const distinct = await relayPeer(); await startRelay(distinct);
    expect(distinct.onFailure).not.toHaveBeenCalled();
    expect(distinct.upstream.stream).not.toBe(first.upstream.stream);
    expect(distinct.source(start()).channelId).not.toBe(first.source(start()).channelId);
    expect(distinct.child.pid).not.toBe(first.child.pid);
  });
});

function latch<T>() {
  let resolve!: (value: T) => void; const promise = new Promise<T>((yes) => { resolve = yes; }); return { promise, resolve };
}
type ReplyHold = "both" | "return" | undefined;
function hostOperator(hold: (record: CarrierEnvelope) => ReplyHold = () => undefined) {
  const starts = new Map<number, ReturnType<typeof latch<CarrierEnvelope>>>();
  const attachments: { child: ChildProcess; stream: Duplex; identity: CarrierIdentity; channelId: string;
    generation: number; notices: unknown[]; records: CarrierEnvelope[]; release: () => void }[] = [];
  const failures: Error[] = []; const observations: CarrierEnvelope[] = [];
  const startFor = (generation: number) => {
    let gate = starts.get(generation); if (gate === undefined) { gate = latch<CarrierEnvelope>(); starts.set(generation, gate); } return gate;
  };
  const options: StudioObservationOptions = {
    attemptId: "host-reload-attempt", observerSha256: digest, executableSha256: digest, operatorIdentity: operator,
    async connect(child, context) {
      const [relay, peer] = pair(); const decoder = new CarrierDecoder(); let sequence = 0; const held: (() => void)[] = [];
      const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
      const joined: CarrierIdentity = { role: "worker", pid: child.pid!, ppid: process.pid, generation: context.generation,
        executableSha256: digest, osBirth: `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]!}` };
      const attachment = { child, stream: relay, identity: joined, channelId: context.channelId, generation: context.generation,
        notices: [] as unknown[], records: [] as CarrierEnvelope[], release() { for (const send of held.splice(0)) send(); } };
      attachments.push(attachment); child.on("message", (message: unknown) => attachment.notices.push(message));
      cleanup.push(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
      peer.on("data", (chunk: Buffer) => decoder.push(chunk, ({ record }) => {
        attachment.records.push(record);
        const ack = () => peer.write(encodeCarrierFrame(reply(record, ++sequence, "ACK")));
        const returned = () => peer.write(encodeCarrierFrame(reply(record, ++sequence, "OBSERVATION_RETURN")));
        const mode = hold(record);
        if (mode === "both") held.push(() => { ack(); returned(); });
        else { ack(); if (mode === "return") held.push(() => { returned(); }); else returned(); }
        if (record.kind === "START") startFor(context.generation).resolve(record);
      }));
      peer.on("end", () => peer.end()); return { identity: joined, stream: relay };
    }, onObservation(record) { observations.push(record); }, onFailure(error) { failures.push(error); }
  };
  return { options, attachments, failures, observations, startFor: (generation: number) => startFor(generation).promise };
}
function observedHost(op: ReturnType<typeof hostOperator>) {
  return StudioWorkerHost.start({ target: fixtureTarget, root: fixtureTarget.cwd, workerEntry: builtWorkerEntry(), env: observedEnv(),
    typescript: { loader: "none", execArgv: [] }, graceMs: 0, observation: op.options });
}
function readyNotices(attachment: ReturnType<typeof hostOperator>["attachments"][number]): unknown[] {
  return attachment.notices.filter((value) => value !== null && typeof value === "object" &&
    (value as { p?: unknown }).p === "omega-studio-ipc/1" && (value as { t?: unknown }).t === "note" &&
    (value as { m?: unknown }).m === "ready");
}
const nextIoTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

describe.skipIf(process.platform !== "linux")("real StudioWorkerHost first/reload START barrier and joined close", () => {
  it.each(["both", "return"] as const)("first-generation missing START %s refuses before ready/import", async (mode) => {
    const op = hostOperator(() => mode); const pending = observedHost(op); const state = watched(pending);
    await op.startFor(1); await nextIoTurn();
    expect(state.state).toBe("pending"); expect(readyNotices(op.attachments[0]!)).toEqual([]);
    await expect(pending).rejects.toThrow(/observation.*(startup|ack|return)/i);
    expect(op.observations).toEqual([]); expect(readyNotices(op.attachments[0]!)).toEqual([]);
  }, 15000);
  it("two-generation positive control joins distinct children, endpoints, channels and generations", async () => {
    const op = hostOperator(); const host = await observedHost(op);
    try {
      expect(host.info().state).toBe("ready"); expect(JSON.stringify(host.project.entries)).toContain("J06UserConfigImportedError");
      const firstProject = host.project; await host.reload([fixture]);
      expect(host.info().state).toBe("ready"); expect(host.info().generation).toBe(2); expect(host.project).not.toBe(firstProject);
      expect(JSON.stringify(host.project.entries)).toContain("J06UserConfigImportedError");
      expect(op.attachments).toHaveLength(2); const [first, second] = op.attachments;
      expect(first!.child).not.toBe(second!.child); expect(first!.stream).not.toBe(second!.stream);
      expect(first!.channelId).not.toBe(second!.channelId); expect(first!.identity.generation).toBe(1); expect(second!.identity.generation).toBe(2);
      for (const a of op.attachments) {
        expect(a.records[0]).toMatchObject({ kind: "START", identity: a.identity, channelId: a.channelId, sequence: 1 });
        expect(readyNotices(a)).toHaveLength(1);
        expect(op.observations.some((r) => r.channelId === a.channelId && r.payload.observationKind === "START")).toBe(true);
      }
      expect(first!.records.at(-1)!.kind).toBe("END"); expect(op.failures).toEqual([]);
    } finally { await host.close(); }
    expect(op.attachments[1]!.records.at(-1)!.kind).toBe("END"); expect(op.failures).toEqual([]);
  }, 15000);
  it.each(["both", "return"] as const)("missing reload START %s never publishes ready/import and refuses stickily", async (mode) => {
    const op = hostOperator((record) => record.identity.generation === 2 && record.kind === "START" ? mode : undefined);
    const host = await observedHost(op); const firstProject = host.project; const published: unknown[] = []; host.onProject((project) => published.push(project));
    const pending = host.reload([fixture]); const state = watched(pending);
    await op.startFor(2); await nextIoTurn(); const second = op.attachments[1]!;
    expect(state.state).toBe("pending"); expect(readyNotices(second)).toEqual([]); expect(host.project).toBe(firstProject);
    expect(published).toEqual([]); expect(host.info().state).not.toBe("ready");
    await expect(pending).rejects.toThrow(/observation/i);
    expect(readyNotices(second)).toEqual([]); expect(published).toEqual([]); expect(host.project).toBe(firstProject);
    await expect(host.reload([fixture])).rejects.toThrow(/observation/i); expect(op.attachments).toHaveLength(2);
    await expect(host.close()).rejects.toThrow(/observation/i); expect(host.info().state).toBe("stopped");
  }, 15000);
  it.each([false, true])("close joins generation-2 startup and its later terminal outcome (missing END ACK=%s)", async (missingEndAck) => {
    const op = hostOperator((record) => record.identity.generation === 2 &&
      (record.kind === "START" || (missingEndAck && record.kind === "END")) ? "both" : undefined);
    const host = await observedHost(op); const published: unknown[] = []; host.onProject((project) => published.push(project));
    const reloading = host.reload([fixture]); const reloadState = watched(reloading); await op.startFor(2);
    const closing = host.close(); const closed = watched(closing); expect(host.close()).toBe(closing);
    await nextIoTurn(); expect(closed.state).toBe("pending"); expect(reloadState.state).toBe("pending");
    expect(host.info().state).toBe("stopped"); expect(readyNotices(op.attachments[1]!)).toEqual([]);
    op.attachments[1]!.release(); // Finish START only; END may still refuse five seconds later.
    if (missingEndAck) {
      await expect(closing).rejects.toThrow(/observation/i); await expect(reloading).rejects.toThrow(/observation/i);
      await expect(host.close()).rejects.toThrow(/observation/i);
    } else { await closing; await reloading; }
    expect(host.close()).toBe(closing); expect(host.info().state).toBe("stopped"); expect(published).toEqual([]);
    expect(op.attachments[1]!.records.some((r) => r.kind === "END")).toBe(true);
    expect(op.attachments[1]!.child.exitCode !== null || op.attachments[1]!.child.signalCode !== null).toBe(true);
  }, 20000);
  it("close also joins a teardown already owned by reload without a duplicate shutdown", async () => {
    const terminal = latch<void>();
    const op = hostOperator((record) => { if (record.kind === "END") { terminal.resolve(undefined); return "both"; } return undefined; });
    const host = await observedHost(op); const reloading = host.reload([fixture]); watched(reloading); await terminal.promise;
    const closing = host.close(); const state = watched(closing); expect(host.close()).toBe(closing);
    await nextIoTurn(); expect(state.state).toBe("pending"); op.attachments[0]!.release();
    await closing; await reloading; expect(op.attachments).toHaveLength(1);
    expect(op.attachments[0]!.records.filter((r) => r.kind === "END")).toHaveLength(1);
    expect(host.info().state).toBe("stopped"); expect(op.failures).toEqual([]);
  }, 15000);
});

it("unsupported birth sampler refuses before fork; no timeOrigin fallback", () => {
  if (process.platform === "linux") return;
  expect(() => prepareObservation({ ...syntheticOperator(true), generation: 1 })).toThrow(/birth.*unsupported/i);
});
