import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { writeOverheadJson } from "./orchestration-overhead-json.js";
import { runOrchestrationBenchmark, runOverheadCli } from "./orchestration-overhead.js";

const stringify = JSON.stringify;

describe("orchestration overhead JSON export", () => {
  it("exports an exact report without whole-report JSON.stringify", async () => {
    const report = await runOrchestrationBenchmark({ scales: [4], shapes: ["diamond"], arms: ["agent-flow"], runs: 3, delayMs: 1, semanticMode: "all-history" });
    const expected = JSON.parse(stringify(report));
    const directory = await mkdtemp(join(tmpdir(), "omega-overhead-json-"));
    const output = join(directory, "report.json");
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((value, replacer, space) => {
      if (value === report) throw new RangeError("sentinel: whole-report stringify");
      return stringify(value, replacer as never, space);
    });
    try {
      await writeOverheadJson(report, createWriteStream(output));
      expect(JSON.parse(await readFile(output, "utf8"))).toEqual(expected);
    } finally {
      spy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("bounds chunks and string escaping while preserving nested transcript values", async () => {
    const controls = Array.from({ length: 32 }, (_, index) => String.fromCharCode(index)).join("");
    const input = "x".repeat(4095) + "😀" + controls + '\\"\\\\\n' + "\ud800x\udc00" + "漢字  ".repeat(100_000);
    const shared = { calls: [{ agentId: "a0", input }], outputs: [], memory: { rssDeltaBytes: -1 }, summary: null };
    const fixture = {
      ["k".repeat(4095) + "😀"]: "long property name",
      ["__proto__"]: "own value",
      constructor: "own value",
      cells: [{ warmup: shared, memoryRun: shared, samples: [shared, shared] }],
      special: [null, true, false, -0, NaN, Infinity, -Infinity, undefined, , ""],
      omitted: undefined,
      ownOnly: Object.assign(Object.create({ inherited: "excluded" }), { own: "included" })
    };
    const expected = JSON.parse(stringify(fixture));
    const buffers: Buffer[] = [];
    const destination = new Writable({ write(chunk: Buffer, _encoding, callback) { buffers.push(chunk); callback(); } });
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((value, replacer, space) => {
      // A slice keeps a surrogate pair whole, so it may be one code unit longer than 4096.
      if ((value !== null && typeof value === "object") || (typeof value === "string" && value.length > 4097)) {
        throw new RangeError("sentinel: unbounded serialization");
      }
      return stringify(value, replacer as never, space);
    });
    try { await writeOverheadJson(fixture, destination); }
    finally { spy.mockRestore(); }
    expect(buffers.length).toBeGreaterThan(1);
    expect(buffers.every((buffer) => buffer.length <= 64 * 1024)).toBe(true);
    const text = Buffer.concat(buffers).toString("utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(JSON.parse(text)).toEqual(expected);
    // review #3555 (P2): byte-exact compact JSON, including a surrogate pair that straddles a slice boundary.
    expect(text).toBe(stringify(fixture) + "\n");
  });

  // review #3555 (P1): traversal is observed without report-data getters (none may run): count produced tokens.
  it("honors a slow destination without eagerly traversing all calls", async () => {
    const calls = Array.from({ length: 64 }, () => ({ input: "x".repeat(128 * 1024) }));
    const byteLength = vi.spyOn(Buffer, "byteLength");
    let release: () => void = () => {};
    let started: () => void = () => {};
    const firstWrite = new Promise<void>((resolve) => { started = resolve; });
    let first = true;
    const destination = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) {
      if (first) { first = false; release = callback; started(); }
      else setImmediate(callback);
    } });
    let settled = false;
    const writing = writeOverheadJson({ calls }, destination).then(() => { settled = true; });
    await firstWrite;
    await nextTurn();
    let early = 0;
    try {
      early = byteLength.mock.calls.length;
      expect(settled).toBe(false);
      // Each 128 KiB input is 32 string slices; a few calls' worth of tokens, not all 64 calls.
      expect(early).toBeLessThanOrEqual(4 * 40);
    } finally { release(); await writing; byteLength.mockRestore(); }
    expect(destination.writableFinished).toBe(true);
  });

  it.each(["array index", "object field"] as const)("refuses an accessor %s before writing any byte or running it", async (where) => {
    let reads = 0;
    const holder: Record<string, unknown> | unknown[] = where === "array index" ? [1] : { a: 1 };
    Object.defineProperty(holder, where === "array index" ? 1 : "b", { enumerable: true, get() { reads += 1; return "changed"; } });
    const buffers: Buffer[] = [];
    const destination = new Writable({ write(chunk: Buffer, _encoding, callback) { buffers.push(chunk); callback(); } });
    const errors: unknown[] = [];
    destination.on("error", (error) => { errors.push(error); });
    const unhandled = vi.fn(); process.on("unhandledRejection", unhandled);
    try {
      await expect(writeOverheadJson({ cells: [holder] }, destination)).rejects.toThrow("accessor");
      await nextTurn();
    } finally { process.off("unhandledRejection", unhandled); }
    expect(reads).toBe(0);
    expect(buffers).toEqual([]);
    expect(destination.destroyed).toBe(true);
    // review #3768 (P1): the pipeline owns the failure; no extra unhandled stream error beyond the rejection.
    expect(unhandled).not.toHaveBeenCalled();
    expect(errors.length).toBeLessThanOrEqual(1);
  });

  // review #3799 (P2): with the DEFAULT destination (no error listener), a validation failure must not surface as an
  // uncaught stream 'error' event (which would fail this run as an unhandled error), only as the rejection.
  it("rejects an accessor report on a listener-free destination without an uncaught stream error", async () => {
    const holder: unknown[] = [];
    Object.defineProperty(holder, 0, { enumerable: true, get() { return 1; } });
    const uncaught = vi.fn(); process.on("uncaughtException", uncaught);
    try {
      const destination = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      await expect(writeOverheadJson({ cells: holder }, destination)).rejects.toThrow("accessor");
      await nextTurn(); await nextTurn();
      expect(destination.destroyed).toBe(true);
    } finally { process.off("uncaughtException", uncaught); }
    expect(uncaught).not.toHaveBeenCalled();
  });

  // review #3768 (P2): a report mutated during streaming is guarded on every traversal: a later Proxy or accessor
  // fails the write without running a trap or getter.
  it.each(["proxy", "accessor"] as const)("guards each traversal against a %s introduced while streaming", async (kind) => {
    let ran = 0;
    const late: Record<string, unknown> = { value: 1 };
    const report = { first: "x".repeat(200_000), later: late };
    const destination = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) {
      if (kind === "proxy") report.later = new Proxy({ value: 1 }, { get() { ran += 1; return 1; }, ownKeys() { ran += 1; return ["value"]; } });
      else Object.defineProperty(late, "value", { configurable: true, enumerable: true, get() { ran += 1; return 2; } });
      setImmediate(callback);
    } });
    await expect(writeOverheadJson(report, destination)).rejects.toThrow(kind === "proxy" ? "Proxy" : "accessor");
    expect(ran).toBe(0);
  });

  it.each(["write", "final"] as const)("propagates destination %s failures", async (phase) => {
    const failure = new Error(`sentinel: ${phase}`);
    const destination = new Writable({
      write(_chunk, _encoding, callback) { callback(phase === "write" ? failure : undefined); },
      final(callback) { callback(phase === "final" ? failure : undefined); }
    });
    await expect(writeOverheadJson({ cells: [] }, destination)).rejects.toBe(failure);
    expect(destination.destroyed).toBe(true);
  });

  it("rejects premature destination close", async () => {
    const destination = new Writable({ write(_chunk, _encoding, _callback) { this.destroy(); } });
    await expect(writeOverheadJson({ cells: [] }, destination)).rejects.toThrow("Premature close");
  });

  it("rejects cycles and closes the destination on generator failure", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const destination = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    await expect(writeOverheadJson(cyclic, destination)).rejects.toThrow("circular reference");
    expect(destination.destroyed).toBe(true);
  });

  it("CLI propagates output errors without printing a success table", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-overhead-json-error-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(runOverheadCli(["--out", directory, "--scales", "4", "--shapes", "diamond", "--arms", "agent-flow", "--repeat", "3", "--delay-ms", "1"])).rejects.toMatchObject({ code: "EISDIR" });
      expect(log).not.toHaveBeenCalled();
    } finally { log.mockRestore(); await rm(directory, { recursive: true, force: true }); }
  });

  it("CLI exports when whole-report JSON.stringify throws a sentinel RangeError", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-overhead-json-cli-"));
    const output = join(directory, "nested", "report.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((value, replacer, space) => {
      if (value !== null && typeof value === "object" && Object.hasOwn(value, "benchmark") && Object.hasOwn(value, "cells")) {
        throw new RangeError("sentinel: whole-report stringify");
      }
      return stringify(value, replacer as never, space);
    });
    try {
      await runOverheadCli(["--out", output, "--scales", "4", "--shapes", "diamond", "--arms", "agent-flow", "--repeat", "3", "--delay-ms", "1"]);
      expect(JSON.parse(await readFile(output, "utf8"))).toMatchObject({ schemaVersion: 2, benchmark: "omega-orchestration-overhead", cells: [{ semanticMode: "all-history" }] });
      expect(log).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      log.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
