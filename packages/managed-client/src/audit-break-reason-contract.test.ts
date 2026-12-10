/**
 * GATE-CMP-017 — EVERY BREAK THE VERIFIER CAN REPORT, ALL THE WAY THROUGH THIS SDK.
 *
 * The defect was never one missing string. It was that the list of break reasons lived in four
 * hand-written copies with nothing tying any of them to the thing that actually decides — so when the
 * verifier learned `length_anchor_mismatch` (GATE-CMP-001's truncated ledger), the SDK did not, and the
 * operator asking "was my control ledger tampered with?" after exactly that attack was told the
 * RESPONSE was malformed. Round 4 pinned the SDK's copy to the verifier's exported list at COMPILE
 * time, which stops the two lists from disagreeing. It cannot stop a reason from being unreachable for
 * some other reason, on some other route — and that is what round 5 found: a ledger with a DELETED
 * MIDDLE ENTRY is reported as `previous_hash_mismatch` by `/os/audit/integrity` and was REFUSED by
 * `audit.list()`, so the one route that would show the operator the damage returned nothing at all.
 *
 * So this file does not enumerate reasons. It enumerates TAMPERS — the file writes an insider with
 * filesystem access makes — drives the REAL verifier over a REAL keyed, anchored, on-disk ledger, and
 * carries whatever it decides through the REAL client on BOTH audit routes. Two properties:
 *
 *   1. ROUND TRIP — every break the verifier reports arrives at the caller as that break, and the
 *      ledger read still hands over the records, tampered or not. Evidence is never withheld.
 *   2. COVERAGE — the SET of reasons these tampers produce EQUALS the list the verifier publishes and
 *      the list this SDK documents. That is what makes the mapping DERIVED instead of maintained: a
 *      reason cannot be added to any list without a tamper here producing it, and the verifier cannot
 *      learn a reason without this file going red.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FileOmegaAuditLogStore,
  OMEGA_AUDIT_CHAIN_BREAK_REASONS,
  auditChainAnchorPath,
  type OmegaAuditLogEntry
} from "@omega/core";

import { OmegaClient } from "./client.js";
import { OMEGA_AUDIT_INTEGRITY_BREAK_REASONS, OmegaAuditResource, type OmegaAuditIntegrityResponse, type OmegaAuditListResponse } from "./runtime-admin.js";

const SIGNING_KEY = Buffer.from("c0ffee".repeat(10) + "ab", "hex");
const OS_AUTHZ_SCHEMA_VERSION = "omega-os-authz/v1";

function authorization(n: number) {
  return {
    protocol: "omega-operation-authorization/v0",
    authorizationId: `authz-${n}`,
    fingerprint: `fingerprint${n}`.padEnd(16, "f"),
    at: `2026-09-13T00:00:0${n}.000Z`,
    principalId: "os-operator",
    action: "kill",
    resource: "process",
    resourceId: `p${n}`,
    decision: "allow",
    reasons: ["operator role grants control"]
  };
}

function readEntries(file: string): OmegaAuditLogEntry[] {
  return (JSON.parse(readFileSync(file, "utf8")) as { entries: OmegaAuditLogEntry[] }).entries;
}

function writeEntries(file: string, entries: readonly OmegaAuditLogEntry[]): void {
  writeFileSync(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, "utf8");
}

/** A real keyed, anchored ledger, written by the real store exactly as the daemon fills it. */
async function seed(): Promise<string> {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "omega-sdk-audit-")), "os-control-audit.json");
  const store = new FileOmegaAuditLogStore(file, SIGNING_KEY);
  for (let n = 0; n < 5; n += 1) {
    await store.record(authorization(n) as never, { recordedAt: `2026-09-13T00:00:0${n}.000Z` });
  }
  expect(readEntries(file).length).toBe(5);
  return file;
}

/**
 * The same matrix the EE contract test drives through the real gate. Mirrored deliberately: one list of
 * attacks, asked of every boundary, so a reason cannot be reachable at one and lost at another.
 */
const TAMPERS: readonly { readonly name: string; readonly apply: (file: string) => void | Promise<void>; readonly expectBroken: boolean }[] = [
  { name: "untouched (positive control — must stay ok)", apply: () => {}, expectBroken: false },
  {
    name: "EDIT one entry's decision",
    apply: (file) => {
      const entries = readEntries(file);
      entries[2] = { ...entries[2]!, authorization: { ...entries[2]!.authorization, decision: "deny" } };
      writeEntries(file, entries);
    },
    expectBroken: true
  },
  {
    name: "DELETE a middle entry",
    apply: (file) => {
      const entries = readEntries(file);
      writeEntries(file, [...entries.slice(0, 2), ...entries.slice(3)]);
    },
    expectBroken: true
  },
  {
    name: "REORDER two entries",
    apply: (file) => {
      const entries = readEntries(file);
      writeEntries(file, [entries[0]!, entries[2]!, entries[1]!, ...entries.slice(3)]);
    },
    expectBroken: true
  },
  {
    name: "TRUNCATE the newest entries (GATE-CMP-001)",
    apply: (file) => writeEntries(file, readEntries(file).slice(0, 3)),
    expectBroken: true
  },
  {
    name: "TRUNCATE then let the daemon write again (the re-link)",
    apply: async (file) => {
      writeEntries(file, readEntries(file).slice(0, 3));
      await new FileOmegaAuditLogStore(file, SIGNING_KEY).record(authorization(9) as never, { recordedAt: "2026-09-13T00:00:09.000Z" });
    },
    expectBroken: true
  },
  { name: "DELETE the anchor sidecar", apply: (file) => rmSync(auditChainAnchorPath(file)), expectBroken: true },
  {
    name: "FORGE the anchor (unsigned height)",
    apply: (file) => {
      const anchor = JSON.parse(readFileSync(auditChainAnchorPath(file), "utf8")) as Record<string, unknown>;
      writeFileSync(auditChainAnchorPath(file), JSON.stringify({ ...anchor, length: 99 }), "utf8");
    },
    expectBroken: true
  },
  {
    name: "ERASE THE WHOLE LEDGER and corrupt its anchor (no entry left to name)",
    apply: (file) => {
      const anchor = JSON.parse(readFileSync(auditChainAnchorPath(file), "utf8")) as Record<string, unknown>;
      rmSync(file);
      writeFileSync(auditChainAnchorPath(file), JSON.stringify({ ...anchor, length: 99 }), "utf8");
    },
    expectBroken: true
  },
  {
    name: "STRIP every hash (a legacy-shaped ledger)",
    apply: (file) => writeEntries(file, readEntries(file).map(({ hash, alg, anchored, ...rest }) => rest as OmegaAuditLogEntry)),
    expectBroken: true
  }
];

/** The client, wired to a fetch that serves exactly the body the EE gate serves for that route. */
function auditOver(body: unknown): OmegaAuditResource {
  const fetchStub = vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  return new OmegaAuditResource(
    new OmegaClient({ baseUrl: "https://runtime.example.test", apiKey: "operator-key", fetch: fetchStub as typeof fetch, maxRetries: 0 })
  );
}

describe("GATE-CMP-017 — the verifier's breaks cross this SDK on BOTH audit routes", () => {
  const emitted = new Set<string>();

  for (const tamper of TAMPERS) {
    it(`${tamper.name}`, async () => {
      const file = await seed();
      await tamper.apply(file);

      // THE VERIFIER — the real one, over the real on-disk ledger, with the real key and anchor.
      const store = new FileOmegaAuditLogStore(file, SIGNING_KEY);
      const verification = await store.verifyChain!();
      const entries = await store.list();
      expect(verification.ok, `${tamper.name}: ok`).toBe(!tamper.expectBroken);

      // THE BODIES the EE gate serves for this state (harness-os/authz.ts), byte for byte in shape.
      const integrityBody = verification.ok
        ? { schemaVersion: OS_AUTHZ_SCHEMA_VERSION, ok: true, length: verification.length }
        : { schemaVersion: OS_AUTHZ_SCHEMA_VERSION, ok: false, length: verification.length, firstBreak: verification.firstBreak };
      // The gate serves APPEND order, reconstructed by ascending entryId (harness-os/authz.ts).
      const appendOrdered = entries.slice().sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
      const listBody = { schemaVersion: OS_AUTHZ_SCHEMA_VERSION, ok: true, count: appendOrdered.length, entries: appendOrdered };

      // 1. THE VERDICT ARRIVES — as the break it is, with its reason intact.
      const integrity = (await auditOver(integrityBody).verifyIntegrity()) as OmegaAuditIntegrityResponse;
      expect(integrity.ok, `${tamper.name}: the SDK must carry the verdict`).toBe(verification.ok);
      if (!verification.ok) {
        expect(integrity.firstBreak, `${tamper.name}: the break must survive the boundary`).toEqual(verification.firstBreak);
        emitted.add(verification.firstBreak.reason);
      }

      // 2. THE EVIDENCE ARRIVES — the records themselves, tampered or not. Withholding them was the
      //    round-5 residual: a deleted middle entry made this call throw and hand back nothing.
      const listed = (await auditOver(listBody).list()) as OmegaAuditListResponse;
      expect(listed.count, `${tamper.name}: the ledger read must not be refused`).toBe(appendOrdered.length);
      expect(listed.entries.map((entry) => entry.entryId)).toEqual(appendOrdered.map((entry) => entry.entryId));
    });
  }

  /**
   * COVERAGE — the assertion that makes this defect unable to recur. The list is no longer believed; it
   * is DERIVED from what the verifier actually does when the ledger is attacked.
   */
  it("the reasons these tampers produce are exactly the reasons both lists publish", () => {
    const produced = [...emitted].sort();
    expect(produced.length, "the tamper matrix must have run before this case").toBeGreaterThan(0);
    expect(produced, "core's published list names a reason no tamper produces, or vice versa").toEqual(
      [...OMEGA_AUDIT_CHAIN_BREAK_REASONS].sort()
    );
    expect(produced, "this SDK's documented list has drifted from what the verifier emits").toEqual(
      [...OMEGA_AUDIT_INTEGRITY_BREAK_REASONS].sort()
    );
  });

  /**
   * THE NEXT REASON, the one no build here has heard of. Openness is not a nicety: a client is
   * routinely older than the runtime it asks, so the reason after these three must arrive as the break
   * it is. Shape still binds — a label must BE a label.
   */
  it("a reason from a newer runtime arrives as the break; a malformed one is still malformed", async () => {
    const firstBreak = {
      index: 4,
      entryId: "audit-000000000004-358fc22f96ea",
      reason: "anchor_witness_mismatch",
      message: "A break reported by a verifier newer than this SDK."
    };
    const served = (await auditOver({ schemaVersion: OS_AUTHZ_SCHEMA_VERSION, ok: false, length: 5, firstBreak }).verifyIntegrity()) as OmegaAuditIntegrityResponse;
    expect(served.firstBreak).toEqual(firstBreak);

    for (const bad of ["", 7, undefined]) {
      await expect(
        auditOver({ schemaVersion: OS_AUTHZ_SCHEMA_VERSION, ok: false, length: 5, firstBreak: { ...firstBreak, reason: bad } }).verifyIntegrity()
      ).rejects.toMatchObject({ name: "OmegaResponseValidationError" });
    }
  });
});
