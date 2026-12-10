import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { benchRepairSnapshotGetCommand, benchRepairSnapshotsCommand } from "./bench-repair-artifacts-command.js";
import { renderCheckoutRollback } from "./update/checkout-rollback.js";

// Two bare cuts classified as CLI-computed text
// display a field that a file supplies unchecked, so a registered value there left its start at the cut, where the output
// boundary cannot recognise it: a loaded snapshot's fingerprint (and in its detail view each file's sha256), cut to
// 12, and a rollback record's commit, cut to 7. Each goes through the registered-aware cut (display-cut.ts cutShaped with HEX_SHAPE). Values are synthetic.

const HEX_REGISTERED = "c0ffee5e1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60";
const CREDENTIAL = `ORCHIDAA${"Kq7".repeat(40)}`;
const ORDINARY = "0123456789abcdef0123456789abcdef01234567";
afterEach(() => {
  delete process.env.OMEGA_NCR_FORWARD_HEX_TOKEN;
  delete process.env.OMEGA_NCR_FORWARD_API_KEY;
  vi.restoreAllMocks();
});

async function snapshotsOutput(fingerprint: string, detailFileSha256?: string): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-ncr-forward-"));
  try {
    const store = path.join(dir, "snapshots.json");
    const snapshot = {
      id: "snap-1", taskId: "task-1", sandboxMode: "local", createdAt: "2026-11-02T00:00:00.000Z", files: [], skipped: [],
      fileCount: 0, skippedCount: 0, totalBytes: 0, fingerprint, forbiddenPaths: [], maxFiles: 10, maxFileBytes: 1000, benchmarkPrivate: true,
      ...(detailFileSha256 !== undefined ? { files: [{ path: "a.txt", bytes: 1, sha256: detailFileSha256 }], fileCount: 1, totalBytes: 1 } : {})
    };
    writeFileSync(store, JSON.stringify({ snapshots: [snapshot] }));
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      out += chunk.toString();
      return true;
    });
    const code = detailFileSha256 === undefined
      ? await benchRepairSnapshotsCommand(["--snapshot-store", store])
      : await benchRepairSnapshotGetCommand(["snap-1", "--snapshot-store", store]);
    vi.restoreAllMocks();
    expect(code).toBe(0);
    expect(out).toContain(detailFileSha256 === undefined ? "- snap-1: task=task-1" : "Files:");
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("BC-036: a loaded snapshot's fingerprint is cut through the registered-aware helper", () => {
  it("a registered value in the fingerprint field shows none of its start", async () => {
    process.env.OMEGA_NCR_FORWARD_HEX_TOKEN = HEX_REGISTERED;
    const out = await snapshotsOutput(HEX_REGISTERED);
    expect(out).not.toContain(HEX_REGISTERED.slice(0, 7));
    expect(out).toContain("fingerprint=[redacted]…");
  });

  it("a registered credential that is not hex shows none of its start either", async () => {
    process.env.OMEGA_NCR_FORWARD_API_KEY = CREDENTIAL;
    const out = await snapshotsOutput(CREDENTIAL);
    expect(out).not.toContain("ORCH");
    expect(out).toContain("fingerprint=[redacted]…");
  });

  it("control: an ordinary hex fingerprint prints its first 12 characters as before", async () => {
    process.env.OMEGA_NCR_FORWARD_HEX_TOKEN = HEX_REGISTERED;
    expect(await snapshotsOutput("b".repeat(64))).toContain(`fingerprint=${"b".repeat(12)}`);
  });

  it("a fingerprint that is not hex is not shown (a file can put any text there; fail closed)", async () => {
    expect(await snapshotsOutput("not-a-hash-value")).toContain("fingerprint=[redacted]…");
  });

  it("the detail view: a registered value in a file's sha256 shows none of its start at the cut", async () => {
    process.env.OMEGA_NCR_FORWARD_HEX_TOKEN = HEX_REGISTERED;
    const out = await snapshotsOutput("b".repeat(64), HEX_REGISTERED);
    expect(out).toContain("- a.txt 1b [redacted]…");
    expect(out).not.toContain(`1b ${HEX_REGISTERED.slice(0, 7)}`);
  });

  it("control: the detail view prints an ordinary file sha256's first 12 characters as before", async () => {
    process.env.OMEGA_NCR_FORWARD_HEX_TOKEN = HEX_REGISTERED;
    expect(await snapshotsOutput("b".repeat(64), "d".repeat(64))).toContain(`- a.txt 1b ${"d".repeat(12)}`);
  });
});

describe("BC-231: a rollback record's commits are cut through the registered-aware helper", () => {
  it("a registered value in record.to (the checkout moved) shows none of its start at the cut", () => {
    process.env.OMEGA_NCR_FORWARD_HEX_TOKEN = HEX_REGISTERED;
    const [text, code] = renderCheckoutRollback({ kind: "moved", root: "/repo", record: { branch: "main", from: ORDINARY, to: HEX_REGISTERED }, head: { branch: "main", commit: ORDINARY } });
    expect(code).toBe(1);
    expect(text).toContain("it left [redacted]… on main");
    expect(text).not.toContain(`it left ${HEX_REGISTERED.slice(0, 7)}`);
  });

  it("a registered value in record.from (git reset failed) shows none of its start at the cut", () => {
    process.env.OMEGA_NCR_FORWARD_HEX_TOKEN = HEX_REGISTERED;
    const [text, code] = renderCheckoutRollback({ kind: "reset-failed", root: "/repo", record: { branch: "main", from: HEX_REGISTERED, to: ORDINARY } });
    expect(code).toBe(1);
    expect(text).toContain("git reset --keep [redacted]… failed in /repo");
    expect(text).not.toContain(`--keep ${HEX_REGISTERED.slice(0, 7)}`);
  });

  it("control: ordinary commits print their 7 characters as before", () => {
    process.env.OMEGA_NCR_FORWARD_HEX_TOKEN = HEX_REGISTERED;
    const [moved] = renderCheckoutRollback({ kind: "moved", root: "/repo", record: { branch: "main", from: "a".repeat(40), to: ORDINARY }, head: { branch: "main", commit: "b".repeat(40) } });
    expect(moved).toContain(`it left ${ORDINARY.slice(0, 7)} on main; now ${"b".repeat(7)} on main`);
    const [failed] = renderCheckoutRollback({ kind: "reset-failed", root: "/repo", record: { branch: "main", from: ORDINARY, to: "a".repeat(40) } });
    expect(failed).toContain(`git reset --keep ${ORDINARY.slice(0, 7)} failed in /repo`);
    const [rolled] = renderCheckoutRollback({ kind: "rolled-back", root: "/repo", branch: "main", from: ORDINARY, to: "a".repeat(40), built: true });
    expect(rolled).toContain(`rolled back ${ORDINARY.slice(0, 7)} → ${"a".repeat(7)} on main`);
  });
});
