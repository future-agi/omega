import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createPromotionDecision } from "./harness-os-contracts.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";

const NOW = new Date(1_700_000_000_000).toISOString();
const clock = () => NOW;
const dirs: string[] = [];
const children: { child: ChildProcess; exited: Promise<{ code: number | null; signal: string | null; stderr: string }> }[] = [];
afterEach(async () => {
  for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await Promise.all(children.splice(0).map(({ exited }) => exited));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function file() { const dir = mkdtempSync(join(tmpdir(), "hpromo-process-")); dirs.push(dir); return join(dir, "decisions.jsonl"); }
function refusal(id: string) {
  return createPromotionDecision({ decision: "reject", subject: { kind: "tool", id }, reason: "fixture refusal", decidedAt: NOW });
}

function writer(filePath: string, tag: string, mode: "append" | "crash", count = 8) {
  const modulePath = fileURLToPath(new URL("./harness-os/runtime/promotion-ledger.ts", import.meta.url));
  const contractPath = fileURLToPath(new URL("./harness-os-contracts.ts", import.meta.url));
  const persistencePath = fileURLToPath(new URL("./harness-os/runtime/persistence.ts", import.meta.url));
  const script = `
    const { createPromotionLedger } = await import(${JSON.stringify(modulePath)});
    const { createPromotionDecision } = await import(${JSON.stringify(contractPath)});
    const { runWithPersistenceSyncIoForTest } = await import(${JSON.stringify(persistencePath)});
    const { fsyncSync, writeSync } = await import("node:fs");
    const [filePath, tag, mode, count] = process.argv.slice(1);
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const now = () => { Atomics.wait(pause, 0, 0, 3); return ${JSON.stringify(NOW)}; };
    const ledger = createPromotionLedger(now, { filePath });
    process.send("ready");
    process.once("message", () => {
      const record = (n) => ledger.record(createPromotionDecision({ decision: "reject", subject: { kind: "tool", id: tag + n }, reason: "fixture refusal", decidedAt: ${JSON.stringify(NOW)} }));
      if (mode === "crash") {
        runWithPersistenceSyncIoForTest({ fsyncSync(fd) {
          fsyncSync(fd);
          writeSync(1, "held\\n");
          Atomics.wait(pause, 0, 0);
        } }, () => record(0));
      } else {
        for (let i = 0; i < Number(count); i++) record(i);
        process.disconnect();
      }
    });`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, filePath, tag, mode, String(count)], {
    cwd: dirname(modulePath), stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += String(chunk); });
  const exited = new Promise<{ code: number | null; signal: string | null; stderr: string }>((resolve) => {
    child.once("error", error => resolve({ code: -1, signal: null, stderr: error.message }));
    child.once("close", (code, signal) => resolve({ code, signal, stderr }));
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.once("message", message => message === "ready" ? resolve() : reject(new Error("unexpected child message")));
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`writer exited before ready: ${code} ${stderr}`)));
  });
  children.push({ child, exited });
  return { child, ready, exited };
}

describe("HPROMO real-process JSONL ledger serialization", () => {
  it("read snapshots include peer appends without reopening the ledger", () => {
    const filePath = file();
    const first = createPromotionLedger(clock, { filePath });
    const second = createPromotionLedger(clock, { filePath });
    const one = first.record(refusal("first"));
    expect(second.list().map(entry => entry.decision.id)).toEqual([one.id]);
    const two = second.record(refusal("second"));
    expect(first.size()).toBe(2);
    expect(first.list().map(entry => entry.decision.id)).toEqual([one.id, two.id]);
    expect(first.verifyChain()).toMatchObject({ valid: true, checkedEntries: 2 });
  });

  it("rejects a changed invalid chain before appending any new bytes", () => {
    const filePath = file();
    const ledger = createPromotionLedger(clock, { filePath });
    ledger.record(refusal("first"));
    const rows = readFileSync(filePath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    rows[0].decision.reason = "tampered fixture reason";
    writeFileSync(filePath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const before = readFileSync(filePath);
    expect(() => ledger.record(refusal("second"))).toThrow(/invalid.*chain/i);
    expect(readFileSync(filePath).equals(before)).toBe(true);
  });

  it("four already-open OS processes serialize all 32 appends into one chain", async () => {
    const filePath = file();
    const writers = ["a", "b", "c", "d"].map(tag => writer(filePath, tag, "append"));
    await Promise.all(writers.map(child => child.ready));
    for (const { child } of writers) child.send("go");
    const exits = await Promise.all(writers.map(child => child.exited));
    for (const result of exits) expect(result.code, result.stderr).toBe(0);
    const ledger = createPromotionLedger(clock, { filePath });
    expect(ledger.size()).toBe(32);
    expect(new Set(ledger.list().map(entry => entry.decision.subject.id)).size).toBe(32);
    expect(ledger.verifyChain()).toMatchObject({ valid: true, checkedEntries: 32 });
  }, 60_000);

  it("recovers a killed append owner and chains after its complete unacknowledged record", async () => {
    const filePath = file();
    const ledger = createPromotionLedger(clock, { filePath });
    ledger.record(refusal("seed"));
    const processWriter = writer(filePath, "crashed", "crash");
    await processWriter.ready;
    const held = new Promise<void>((resolve, reject) => {
      let stdout = "";
      processWriter.child.stdout!.on("data", chunk => { stdout += String(chunk); if (stdout.includes("held\n")) resolve(); });
      processWriter.child.once("close", () => reject(new Error("writer exited before append boundary")));
    });
    processWriter.child.send("go");
    await held;
    processWriter.child.kill("SIGKILL");
    expect((await processWriter.exited).signal).toBe("SIGKILL");
    ledger.record(refusal("after-crash"));
    const reopened = createPromotionLedger(clock, { filePath });
    expect(reopened.list().map(entry => entry.decision.subject.id)).toEqual(["seed", "crashed0", "after-crash"]);
    expect(reopened.verifyChain()).toMatchObject({ valid: true, checkedEntries: 3 });
  }, 60_000);
});
