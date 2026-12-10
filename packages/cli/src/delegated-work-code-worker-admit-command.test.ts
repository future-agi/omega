import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODE_WORKER_ADMIT_USAGE } from "./delegated-work-code-worker-admit-command.js";

vi.setConfig({ testTimeout: 60_000 });

let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-admit-hard-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

const p = (n: string) => path.join(tmp, n);
const stores = () => ["--mailbox-store", p("mb.json"), "--store", p("dw.sqlite"), "--subagent-session-store", p("sa.json"), "--adapter-store", p("ad.json")];

async function manifest(name: string, script: string, extra: Record<string, unknown> = {}): Promise<string> {
  const file = p(name);
  await writeFile(file, JSON.stringify({
    adapterId: `code-worker:${name}`, createdAt: "2026-06-01T12:29:00.000Z", name,
    command: process.execPath, args: ["-e", script], taskDelivery: "stdin",
    roles: ["implementer"], capabilityRefs: ["code_edit", "test_execution"], ...extra
  }), "utf8");
  return file;
}

async function run(args: string[]): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((c: string | Uint8Array) => { chunks.push(typeof c === "string" ? c : Buffer.from(c).toString("utf8")); return true; }) as typeof process.stdout.write;
  try {
    const { delegatedWork } = await import("./index.js");
    return { code: await delegatedWork(["code-worker-admit", ...args]), out: chunks.join("") };
  } finally { process.stdout.write = original; }
}

const OK = "let i='';process.stdin.on('data',c=>i+=c);process.stdin.on('end',()=>process.stdout.write('done:'+i.length));";

describe("delegated-work code-worker-admit: refusals happen before anything is saved or run", () => {
  it("no --task/--task-file throws the usage line", async () => {
    await expect(run([await manifest("m.json", OK), ...stores()])).rejects.toThrow(CODE_WORKER_ADMIT_USAGE);
  });
  it("a task but no manifest, no --adapter-id and no --stdin throws the usage line", async () => {
    await expect(run(["--task", "t", ...stores()])).rejects.toThrow(/Usage: omega delegated-work code-worker-admit/);
  });
  it("an unknown --adapter-id is reported as not found, and no session is created", async () => {
    await expect(run(["--adapter-id", "ghost", "--task", "t", ...stores()])).rejects.toThrow(/adapter record not found: ghost/i);
    expect(existsSync(p("mb.json"))).toBe(false);
  });
  it("a manifest carrying a --redaction-secret value is refused, saving nothing and never echoing the value", async () => {
    const secret = "zz-redact-me-1234";
    const m = await manifest("leak.json", OK, { metadata: { note: secret } });
    const err = await run([m, "--task", "t", "--redaction-secret", secret, ...stores()]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/redaction secret; nothing was saved/);
    expect((err as Error).message).not.toContain(secret);
    expect(existsSync(p("ad.json"))).toBe(false);
    expect(existsSync(p("mb.json"))).toBe(false);
  });
  it("a manifest with a literal credential is refused without --allow-literal and nothing is written", async () => {
    const m = await manifest("lit.json", OK, { args: ["-e", OK, "--api-key", "correct-horse-battery-staple"] });
    const err = await run([m, "--task", "t", ...stores()]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("correct-horse-battery-staple");
    expect(existsSync(p("ad.json"))).toBe(false);
  });
  it("a stored adapter record that carries a redaction value is refused on the --adapter-id path too", async () => {
    const secret = "stored-secret-9876";
    const m = await manifest("stored.json", OK, { metadata: { note: secret } });
    const saved = await run([m, "--task", "t", "--adapter-record-id", "rec1", "--json", ...stores()]);
    expect(saved.code === 0 || saved.code === 1).toBe(true);
    await expect(run(["--adapter-id", "rec1", "--task", "t", "--redaction-secret", secret, ...stores()])).rejects.toThrow(/nothing was saved or run/);
  });
});

describe("delegated-work code-worker-admit: outcomes", () => {
  it("a worker that succeeds yields exit 0 and a ready kit with the worker run recorded", async () => {
    const r = await run([await manifest("ok.json", OK), "--task", "hello", "--json", ...stores(), "--kit-out", p("kit.json")]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.workerRecords).toHaveLength(1);
    expect(j.workerRecords[0]).toMatchObject({ kind: "delegated_work_session", status: "succeeded" });
    expect(j.kit.ready).toBe(true);
    expect(JSON.parse(await readFile(p("kit.json"), "utf8")).ready).toBe(true);
  });

  it("a worker that exits non-zero is NOT ready: exit 1 and no success record; --allow-failed turns the exit code to 0 without changing the kit", async () => {
    const m = await manifest("bad.json", "process.stdin.resume();process.stdin.on('end',()=>process.exit(3));");
    const r = await run([m, "--task", "hello", "--json", ...stores(), "--session-id", "s-bad"]);
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out);
    expect(j.kit.ready).toBe(false);
    expect(j.workerRecords.every((w: { status: string }) => w.status !== "succeeded")).toBe(true);
    const again = await run(["--adapter-id", j.adapterRecord.id, "--task", "hello", "--json", "--allow-failed", ...stores(), "--session-id", "s-bad-2"]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.out).kit.ready).toBe(false);
  });

  it("a worker that exceeds --timeout-ms fails the admission instead of hanging", async () => {
    const m = await manifest("slow.json", "process.stdin.resume();setTimeout(()=>{},60000);");
    const r = await run([m, "--task", "hello", "--json", "--timeout-ms", "700", ...stores(), "--session-id", "s-slow"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).kit.ready).toBe(false);
  });

  it("without --json it prints one human line naming adapter, pool and eval status", async () => {
    const r = await run([await manifest("human.json", OK), "--task", "hi", ...stores()]);
    expect(r.out).toMatch(/^Code worker adapter admission: \S+ adapter=code-worker:human\.json pool=\S+ eval=\S+\n$/);
  });
});
