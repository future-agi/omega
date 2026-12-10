// StudioReceiptLog on its own, on a real audit file: no server and no model (deterministic). A list reads the stored
// rows and leaves the cache alone, but replays and decisions still read the cache the first write after opening
// loads: a list read racing that write must not disturb it, or the next receipt would link past the write and break
// an untampered chain.

import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioReceiptLog } from "./receipt-log.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const clock = () => new Date("2026-10-14T00:00:00.000Z");
const draft = (n: number) => ({ action: "write" as const, operationId: "test", summary: `write ${n}` });

describe("StudioReceiptLog", () => {
  it("resolves one reserved id across independent caches and refuses conflicting drafts", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-receipt-log-"));
    dirs.push(dir);
    const file = path.join(dir, "audit.sqlite");
    const first = await StudioReceiptLog.open(file, clock), peer = await StudioReceiptLog.open(file, clock);
    const reserved = { ...draft(1), id: "reserved", detail: { reason: "maintenance", count: 2 } };
    try {
      expect(await first.get(reserved.id)).toBeUndefined();
      expect(await peer.get(reserved.id)).toBeUndefined();
      const [written, retried] = await Promise.all([first.append(reserved, "id"),
        peer.append({ ...reserved, detail: { count: 2, reason: "maintenance" } }, "id")]);
      expect(retried).toEqual(written);
      await expect(peer.append({ ...reserved, summary: "different operation" }, "id")).rejects.toThrow(/conflicts/);
      expect((await peer.list()).receipts.map(({ id }) => id)).toEqual([reserved.id]);
      expect((await first.verify()).ok).toBe(true);
    } finally { first.close(); peer.close(); }
  });

  it("a list read that starts while the first write after opening is under way takes nothing from it: seqs follow on", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-receipt-log-"));
    dirs.push(dir);
    const seed = path.join(dir, "seed.sqlite");
    const first = await StudioReceiptLog.open(seed, clock);
    for (const n of [1, 2, 3]) await first.append(draft(n));
    first.close();
    const seen: string[] = [];
    for (let ticks = 0; ticks < 40; ticks += 1) {
      const file = path.join(dir, `audit-${ticks}.sqlite`);
      copyFileSync(seed, file);
      const log = await StudioReceiptLog.open(file, clock);
      try {
        const written = log.append(draft(4));
        for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
        await Promise.all([log.list(), written]);
        const next = await log.append(draft(5));
        const seqs = (await log.list()).receipts.map((receipt) => receipt.seq).join(",");
        const ok = (await log.verify()).ok;
        if (next.seq !== 5 || seqs !== "5,4,3,2,1" || !ok) seen.push(`${ticks}: next ${next.seq}, listed ${seqs}, verify ${ok}`);
      } finally { log.close(); }
    }
    expect(seen).toEqual([]);
  });
});
