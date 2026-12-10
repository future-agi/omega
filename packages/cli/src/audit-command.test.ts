import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { authorizeOmegaOperation, FileOmegaAuditLogStore, type OmegaAccessPolicy } from "@omega/core";
import { auditCommand } from "./audit-command.js";

const policy: OmegaAccessPolicy = {
  roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }],
  defaultDecision: "deny"
};

function cap() {
  let s = "";
  let e = "";
  return {
    io: { stdout: { write: (c: string) => { s += c; return true; } }, stderr: { write: (c: string) => { e += c; return true; } } },
    get: () => s,
    err: () => e
  };
}

async function twoEntryLedger(prefix: string, key?: Buffer): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const file = path.join(dir, "audit.json");
  const store = new FileOmegaAuditLogStore(file, key);
  await store.record(
    authorizeOmegaOperation({ id: "u1", roles: ["admin"] }, { action: "promote", resource: "release" }, policy),
    { recordedAt: "2026-06-02T00:00:00.000Z" }
  );
  await store.record(
    authorizeOmegaOperation({ id: "u2", roles: ["viewer"] }, { action: "promote", resource: "release" }, policy),
    { recordedAt: "2026-06-02T00:00:01.000Z" }
  );
  return { dir, file };
}

async function tamperFirstEntry(file: string): Promise<void> {
  const raw = JSON.parse(await readFile(file, "utf8")) as { entries: Array<{ authorization: { principalId: string } }> };
  raw.entries[0]!.authorization.principalId = "mallory";
  await writeFile(file, JSON.stringify(raw));
}

describe("omega audit logs CLI", () => {
  it("lists recorded decisions (most-recent first), filters by decision, and gets by entryId", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-cli-"));
    const file = path.join(dir, "audit.json");
    const store = new FileOmegaAuditLogStore(file);
    const allowEntry = await store.record(
      authorizeOmegaOperation({ id: "u1", roles: ["admin"] }, { action: "promote", resource: "release" }, policy),
      { recordedAt: "2026-06-02T00:00:00.000Z" }
    );
    await store.record(
      authorizeOmegaOperation({ id: "u2", roles: ["viewer"] }, { action: "promote", resource: "release" }, policy),
      { recordedAt: "2026-06-02T00:00:01.000Z" }
    );

    const list = cap();
    expect(await auditCommand(["logs", "list", "--store", file, "--json"], list.io)).toBe(0);
    const parsed = JSON.parse(list.get());
    expect(parsed.length).toBe(2);
    expect(parsed[0].authorization.decision).toBe("deny"); // most-recent first

    const denyList = cap();
    await auditCommand(["logs", "list", "--store", file, "--decision", "deny", "--json"], denyList.io);
    expect(JSON.parse(denyList.get()).length).toBe(1);
    expect(JSON.parse(denyList.get())[0].authorization.principalId).toBe("u2");

    const got = cap();
    expect(await auditCommand(["logs", "get", allowEntry.entryId, "--store", file, "--json"], got.io)).toBe(0);
    expect(JSON.parse(got.get()).authorization.decision).toBe("allow");

    const miss = cap();
    expect(await auditCommand(["logs", "get", "no-such-entry", "--store", file], miss.io)).toBe(1);
  });

  // W-045: a mistyped --store printed [] and exited 0, indistinguishable from an empty ledger.
  it("an explicit --store that does not exist is an input error (exit 2), not an empty ledger", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-cli-missing-"));
    const missing = path.join(dir, "none.json");

    const list = cap();
    expect(await auditCommand(["logs", "list", "--store", missing, "--json"], list.io)).toBe(2);
    expect(list.get()).toBe(`error: audit log store ${missing} not found\n`);

    const got = cap();
    expect(await auditCommand(["logs", "get", "some-entry", "--store", missing], got.io)).toBe(2);
    expect(got.get()).toBe(`error: audit log store ${missing} not found\n`);
    await expect(readdir(dir)).resolves.toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });

  it("without --store, a project with no ledger yet still lists nothing and exits 0", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-cli-fresh-"));
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const list = cap();
      expect(await auditCommand(["logs", "list", "--json"], list.io)).toBe(0);
      expect(JSON.parse(list.get())).toEqual([]);
    } finally {
      process.chdir(previous);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("help exits 0", async () => {
    const help = cap();
    expect(await auditCommand(["help"], help.io)).toBe(0);
    expect(help.get()).toContain("omega audit logs");
  });

  // cap:607 / doc:582: a misspelt --decision silently dropped the filter and listed every entry.
  it("an unknown --decision is an input error (exit 2), not an unfiltered list", async () => {
    const { dir, file } = await twoEntryLedger("omega-audit-cli-decision-");
    const list = cap();
    expect(await auditCommand(["logs", "list", "--store", file, "--decision", "denied", "--json"], list.io)).toBe(2);
    expect(list.get()).toBe("error: --decision must be allow or deny (got denied)\n");
    const missingValue = cap();
    expect(await auditCommand(["logs", "list", "--store", file, "--decision"], missingValue.io)).toBe(2);
    await rm(dir, { recursive: true, force: true });
  });

  // cap:127: the CLI read the ledger but never checked its hash chain.
  it("verify exits 0 on an intact chain and 1 on a tampered one; list warns on the tampered ledger", async () => {
    const { dir, file } = await twoEntryLedger("omega-audit-cli-verify-");
    const ok = cap();
    expect(await auditCommand(["logs", "verify", "--store", file], ok.io)).toBe(0);
    expect(ok.get()).toContain("chain ok: 2 entries");
    const okList = cap();
    await auditCommand(["logs", "list", "--store", file], okList.io);
    expect(okList.err()).toBe("");

    await tamperFirstEntry(file);
    const broken = cap();
    expect(await auditCommand(["logs", "verify", "--store", file], broken.io)).toBe(1);
    expect(broken.get()).toContain("chain BROKEN at index 0");
    const brokenJson = cap();
    expect(await auditCommand(["logs", "verify", "--store", file, "--json"], brokenJson.io)).toBe(1);
    expect(JSON.parse(brokenJson.get())).toMatchObject({ ok: false, firstBreak: { index: 0, reason: "hash_mismatch" } });

    const warned = cap();
    expect(await auditCommand(["logs", "list", "--store", file, "--json"], warned.io)).toBe(0);
    expect(JSON.parse(warned.get()).length).toBe(2);
    expect(warned.err()).toContain("warning: the audit chain does not verify");
    await rm(dir, { recursive: true, force: true });
  });

  it("verify reads an HMAC key from --key-env (base64) and needs it for a keyed ledger", async () => {
    const key = Buffer.from("0123456789abcdef0123456789abcdef");
    const { dir, file } = await twoEntryLedger("omega-audit-cli-keyed-", key);
    const env = "OMEGA_TEST_AUDIT_KEY_L13";
    process.env[env] = key.toString("base64");
    try {
      const keyed = cap();
      expect(await auditCommand(["logs", "verify", "--store", file, "--key-env", env], keyed.io)).toBe(0);
      const keyless = cap();
      expect(await auditCommand(["logs", "verify", "--store", file], keyless.io)).toBe(1);
      expect(keyless.get()).toContain("no verification key was supplied");
      const unset = cap();
      expect(await auditCommand(["logs", "verify", "--store", file, "--key-env", "OMEGA_TEST_AUDIT_KEY_UNSET_L13"], unset.io)).toBe(2);
      expect(unset.get()).toContain("OMEGA_TEST_AUDIT_KEY_UNSET_L13 is not set");
      const listNote = cap();
      expect(await auditCommand(["logs", "list", "--store", file], listNote.io)).toBe(0);
      expect(listNote.err()).toContain("--key-env");
    } finally {
      delete process.env[env];
      await rm(dir, { recursive: true, force: true });
    }
  });
});
