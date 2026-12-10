import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DurableAdmissionGate, OffloadStore } from "./offload.js";
import { purgeOmegaAgentSession } from "./purge.js";
import { sessionPaths } from "./session-store.js";

const dirs: string[] = [];
const limits = { atChars: 3_000, maxEntries: 10, maxBytes: 100_000 };
const refuse = (code: string, problem: string): never => { throw new Error(`${code}: ${problem}`); };
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function store() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-context-privacy-"))); dirs.push(root);
  const paths = sessionPaths(root, "synthetic-session");
  const outputs = await OffloadStore.open(paths.chain, "synthetic-session", limits, refuse);
  return { root, paths, outputs };
}

// Synthetic fixtures only. No provider calls, host inputs or real credentials.
describe("context privacy v1", () => {
  it("keeps the new preview policy off unless explicitly enabled", async () => {
    const { outputs } = await store();
    const content = `Authorization: Bearer synthetic-default-control\n${"x".repeat(8_000)}`;
    const gate = new DurableAdmissionGate(outputs, limits, () => {});
    expect(gate.admit({ tool: "synthetic_tool", content, turn: 1 }).content).toContain("synthetic-default-control");
  });

  it("redacts durable excerpts before clipping but keeps the verified raw body in the same session", async () => {
    const { outputs } = await store();
    const secret = "synthetic-authorization-value-123456789";
    const content = `Authorization: Bearer ${secret}\n${"x".repeat(8_000)}`;
    const events: unknown[] = [];
    const gate = new DurableAdmissionGate(outputs, limits, (id, tool, chars) => events.push({ id, tool, chars }), { redactPreviews: true });
    const admitted = gate.admit({ tool: "synthetic_tool", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    expect(admitted.content).toMatch(/\[redacted:/i);
    expect(admitted.content).not.toContain(secret);
    expect(admitted.rawChars).toBe(content.length);
    expect(gate.expand({ id: admitted.id!, turn: 2 })).toMatchObject({ ok: true, content });
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it.each([false, true])("scans complete text before head/tail clipping (durable=%s)", async (durable) => {
    const { outputs } = await store();
    const secret = "synthetic-boundary-token-0123456789";
    // One authorization value straddles each slice boundary. Neither fragment may escape.
    const content = `${"h".repeat(1_570)} Authorization: Bearer ${secret}\n${"m".repeat(6_000)}\nAuthorization: Bearer ${secret}${"z".repeat(570)}`;
    const gate = new DurableAdmissionGate(durable ? outputs : undefined, limits, () => {}, { redactPreviews: true });
    const admitted = gate.admit({ tool: "synthetic_tool", content, turn: 1 });
    expect(admitted.content).not.toContain("synthetic-boundary");
    expect(admitted.content).not.toContain("0123456789");
    expect(admitted.content).toMatch(/\[redacted:/i);
  });

  it("uses the shared secret detector for non-authorization values", async () => {
    const { outputs } = await store();
    const secret = `sk-${"aB9x".repeat(12)}`;
    const gate = new DurableAdmissionGate(outputs, limits, () => {}, { redactPreviews: true });
    const admitted = gate.admit({ tool: "synthetic_tool", content: `${secret}\n${"x".repeat(8_000)}`, turn: 1 });
    expect(admitted.content).not.toContain(secret);
    expect(admitted.content).toMatch(/\[redacted:/i);
  });

  it("does not leak raw text when the durable save fails", async () => {
    const { outputs } = await store();
    const gate = new DurableAdmissionGate(outputs, limits, () => {}, { redactPreviews: true });
    const secret = "synthetic-fallback-token";
    const content = `Authorization: Bearer ${secret}\n${"x".repeat(limits.maxBytes + 1)}`;
    const admitted = gate.admit({ tool: "synthetic_tool", content, turn: 1 });
    expect(admitted.mode).toBe("verbatim");
    expect(admitted.content).not.toContain(secret);
    expect(admitted.content).toMatch(/\[redacted:/i);
  });

  it("retains the raw expansion when redaction compresses below the offload threshold", async () => {
    const { outputs } = await store();
    const content = (`Bearer ${"s".repeat(200)}\n`).repeat(40);
    const gate = new DurableAdmissionGate(outputs, limits, () => {}, { redactPreviews: true });
    const admitted = gate.admit({ tool: "synthetic_tool", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    expect(admitted.id).toMatch(/^o[0-9a-f]{12}$/);
    expect(admitted.content).not.toContain("s".repeat(200));
    expect(gate.expand({ id: admitted.id!, turn: 2 })).toMatchObject({ ok: true, content });
  });

  it.each([false, true])("never weakens browser structural masking when numeric PII is screened (durable=%s)", async (durable) => {
    const { outputs } = await store();
    for (const padding of ["", "b".repeat(5_000)]) {
      const content = JSON.stringify({ protocol: "omega-browser-snapshot/v0", rowId: 4111111111111111,
        cookie: "synthetic-cookie-value", password: "synthetic-password-value", padding });
      const baseline = new DurableAdmissionGate(undefined, limits, () => {}).admit({ tool: "synthetic_browser", content, turn: 1 });
      expect(baseline.content).not.toContain("synthetic-cookie-value");
      expect(baseline.content).not.toContain("synthetic-password-value");
      const gate = new DurableAdmissionGate(durable ? outputs : undefined, limits, () => {}, { redactPreviews: true });
      const admitted = gate.admit({ tool: "synthetic_browser", content, turn: 1 });
      expect(admitted.content).not.toContain("synthetic-cookie-value");
      expect(admitted.content).not.toContain("synthetic-password-value");
      expect(admitted.content).not.toContain("4111111111111111");
      expect(admitted.content).toContain("BROWSER GROUNDING");
      if (admitted.id && !durable) {
        expect(JSON.stringify(gate.expand({ id: admitted.id, turn: 2 }))).not.toContain("synthetic-cookie-value");
      }
    }
  });

  it("leaves retention off unless explicitly requested, then reports only deleted ids and sizes", async () => {
    const { outputs } = await store();
    const old = outputs.save("synthetic_tool", "old synthetic body");
    const fresh = outputs.save("synthetic_tool", "fresh synthetic body");
    await utimes(path.join(outputs.dir, `${old}.json`), new Date(0), new Date(0));
    expect(outputs.pruneExpired()).toBe(0);
    expect(outputs.load(old).ok).toBe(true);
    const events: unknown[] = [];
    expect(outputs.pruneExpired(7, (event) => events.push(event))).toBe(1);
    expect(outputs.load(old).ok).toBe(false);
    expect(outputs.load(fresh).ok).toBe(true);
    expect(events).toEqual([{ id: old, bytes: expect.any(Number) }]);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 36_501])("refuses invalid retention %s before deleting anything", async (days) => {
    const { outputs } = await store();
    const id = outputs.save("synthetic_tool", "keep");
    await utimes(path.join(outputs.dir, `${id}.json`), new Date(0), new Date(0));
    expect(() => outputs.pruneExpired(days)).toThrow(/retentionDays/);
    expect(outputs.load(id).ok).toBe(true);
  });

  it("existing session purge covers both output and archive descendants", async () => {
    const { root, paths, outputs } = await store();
    outputs.save("synthetic_tool", "synthetic output");
    const archive = path.join(paths.dir, "archive");
    await mkdir(archive, { mode: 0o700 });
    await writeFile(path.join(archive, "synthetic.json"), "{}", { mode: 0o600 });
    const result = await purgeOmegaAgentSession(root, "synthetic-session");
    // Includes the live purge claim, created inside the session tree before the recursive removal.
    expect(result).toMatchObject({ kind: "session", removed: true, files: 3 });
    await expect(realpath(outputs.dir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(realpath(archive)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
