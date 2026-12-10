import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { keyedDigestHex, stableJson } from "./audit-chain-digest.js";
import {
  auditChainOffsiteWitnessPath,
  capabilityPackJournalHeightState,
  readAuditChainOffsiteWitness,
  readCapabilityPackJournalAnchor as readCapabilityPackJournalAnchorForTest,
  readCapabilityPackJournalWitness as readCapabilityPackJournalWitnessForTest,
  capabilityPackJournalAnchorPath,
  capabilityPackJournalWitnessPath,
  commitCapabilityPackJournalHeight,
  FileCapabilityPackMutationJournal,
  makeAuditChainAnchor,
  makeAuditChainAnchorWitness,
  resolveLedgerPathForOffsiteWitness,
  type CapabilityPackJournalEntry,
  type CapabilityPackJournalVerificationResult
} from "./index.js";

/**
 * GATE-CMP-005 — tail truncation and deletion of the CAPABILITY-PACK MUTATION JOURNAL.
 *
 * The SAME defect class as GATE-CMP-001, in a second ledger. The hash chain already caught an EDITED
 * entry and a deleted MIDDLE entry. It could not catch the deletion of the NEWEST entry — the
 * `apply_completed` record proving files were written — because what remains links to itself perfectly;
 * nor the deletion of the whole file, which reported "verified, Entries: 0". These tests drive the real
 * FileCapabilityPackMutationJournal over a real file, mutate that file exactly as someone with
 * filesystem write access would, and ask the product's own verifier what it thinks.
 *
 * The anchor is UNKEYED by default because the journal's own chain is unkeyed sha256: this closes a hole
 * where height was not covered AT ALL. It is not a claim of insider-tamper-evidence. The last cases
 * exercise the keyed mode that exists for convergence with the control chain.
 */

/** A journal written by the PIN build (omega 81f582cf), before the height anchor existed. Verbatim. */
const LEGACY_PIN_JOURNAL = "{\"id\":\"skillpack_journal_d0148292-eb90-43f8-b55a-d6fd64418b24\",\"timestamp\":\"2026-09-12T03:37:55.889Z\",\"sequence\":1,\"kind\":\"install_recorded\",\"installId\":\"skillpack_install_623f388a-2823-4fcc-9350-bdba89afc7b9\",\"packId\":\"local.pack\",\"sourceFingerprint\":\"674eb344c944797d465a3f3fe0167d9d9d0d60d0fadd938121b74d6d9fcd0fdd\",\"actor\":\"omega-cli\",\"previousHash\":null,\"payload\":{\"store\":\"/var/folders/j8/zg797lzx76zd488fs3205xp80000gn/T//pack-journal-legacy-1fjwfK/installations.json\",\"status\":\"installed\",\"sourceFingerprint\":\"674eb344c944797d465a3f3fe0167d9d9d0d60d0fadd938121b74d6d9fcd0fdd\",\"activationEvidence\":{\"sourceVersionPinned\":false,\"provenanceVerified\":false,\"provenanceAttestation\":null,\"permissionDiffReviewed\":true,\"memorySeedDiffReviewed\":true,\"doctorPassed\":true,\"evalPassed\":true,\"doctorReport\":null,\"evalReport\":null,\"rollbackRef\":\"rollback-legacy\"},\"commandReports\":[]},\"hash\":\"34a55a5a69a1ce949c7cc497f21ebac063f2756c95bbf0e18500e4f481659fab\"}\n{\"id\":\"skillpack_journal_fe2a171d-8202-4414-a3c7-3bcd9f9aff0a\",\"timestamp\":\"2026-09-12T03:37:55.902Z\",\"sequence\":2,\"kind\":\"apply_completed\",\"installId\":\"skillpack_install_623f388a-2823-4fcc-9350-bdba89afc7b9\",\"packId\":\"local.pack\",\"sourceFingerprint\":\"674eb344c944797d465a3f3fe0167d9d9d0d60d0fadd938121b74d6d9fcd0fdd\",\"actor\":\"omega-cli\",\"previousHash\":\"34a55a5a69a1ce949c7cc497f21ebac063f2756c95bbf0e18500e4f481659fab\",\"payload\":{\"installId\":\"skillpack_install_623f388a-2823-4fcc-9350-bdba89afc7b9\",\"workspaceRoot\":\"/var/folders/j8/zg797lzx76zd488fs3205xp80000gn/T/pack-journal-legacy-1fjwfK/workspace\",\"installedRoot\":\"/var/folders/j8/zg797lzx76zd488fs3205xp80000gn/T/pack-journal-legacy-1fjwfK/workspace/.omega/skillpacks/skillpack_install_623f388a-2823-4fcc-9350-bdba89afc7b9\",\"digest\":\"6659d1f629d4289c2ea03fb0c924755466fde3567a78de435e36a6f8968ec3ba\",\"files\":4,\"verificationOk\":null},\"hash\":\"2d4b5b65f9fe061f91c6573d2ae16505d05148817d927d7ac89aa9f1f0da46b0\"}\n";

async function newJournalPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-pack-journal-anchor-"));
  return path.join(dir, "journal.jsonl");
}

/** Append `count` entries through the product's own writer, exactly as the CLI does. */
async function seed(file: string, count = 2, key?: Buffer): Promise<FileCapabilityPackMutationJournal> {
  const journal = new FileCapabilityPackMutationJournal(file, key);
  const kinds = ["install_recorded", "apply_completed", "verify_completed"] as const;
  for (let index = 0; index < count; index += 1) {
    await journal.append({
      kind: kinds[index % kinds.length]!,
      installId: "skillpack_install_gate_cmp_005",
      packId: "local.pack",
      actor: "omega-cli",
      payload: { step: index }
    });
  }
  return journal;
}

async function readLines(file: string): Promise<CapabilityPackJournalEntry[]> {
  const raw = await readFile(file, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as CapabilityPackJournalEntry);
}

async function writeLines(file: string, entries: readonly CapabilityPackJournalEntry[]): Promise<void> {
  const body = entries.map((entry) => JSON.stringify(entry)).join("\n");
  await writeFile(file, entries.length > 0 ? `${body}\n` : "", "utf8");
}

function codes(verification: CapabilityPackJournalVerificationResult): string[] {
  return verification.issues.map((issue) => issue.code);
}

describe("capability-pack journal — the mutations someone with fs-write can make", () => {
  it("an untouched journal verifies and leaves a height anchor beside it", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 3);

    const verification = await journal.verify();
    expect(verification.ok).toBe(true);
    expect(verification.entries).toHaveLength(3);
    expect(verification.issues).toEqual([]);
    const anchor = JSON.parse(await readFile(capabilityPackJournalAnchorPath(file), "utf8")) as { length: number };
    expect(anchor.length).toBe(3);
  });

  it("EDIT one entry in place is caught (hash_mismatch) — the chain already did this", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    const entries = await readLines(file);
    await writeLines(file, [{ ...entries[0]!, installId: "skillpack_install_TAMPERED" }, entries[1]!]);

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.entries).toHaveLength(2);
    expect(codes(verification)).toContain("hash_mismatch");
  });

  it("DELETE a MIDDLE entry is caught (previous_hash_mismatch) — the chain already did this", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 4);
    const entries = await readLines(file);
    await writeLines(file, [...entries.slice(0, 1), ...entries.slice(2)]);

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(codes(verification)).toContain("previous_hash_mismatch");
  });

  it("DELETE THE LAST ENTRY (apply_completed) is caught — THE DEFECT", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    const entries = await readLines(file);
    expect(entries[1]!.kind).toBe("apply_completed");
    await writeLines(file, entries.slice(0, 1));

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.entries).toHaveLength(1);
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("holds 1 entries but its signed anchor commits to 2");
    // The break NAMES the entry that vanished, so an operator knows what was erased.
    expect(verification.issues[0]!.message).toContain(entries[1]!.id);
  });

  it("DELETE THE WHOLE journal.jsonl is caught — an empty journal that once had entries must not verify", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    await rm(file);

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.entries).toEqual([]);
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("holds 0 entries but its signed anchor commits to 2");
  });

  it("TRUNCATE journal.jsonl to zero bytes is caught", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    await writeFile(file, "", "utf8");

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
  });

  it("DELETE THE ANCHOR alone is caught — the marker lives inside each hashed entry", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    await rm(capabilityPackJournalAnchorPath(file));

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("its signed height anchor is missing from disk");
  });

  it("STRIP the anchored marker to dodge the anchor is caught by the chain itself", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    const entries = await readLines(file);
    await writeLines(
      file,
      entries.map((entry) => {
        const { anchored, ...withoutMarker } = entry;
        void anchored;
        return withoutMarker as CapabilityPackJournalEntry;
      })
    );
    await rm(capabilityPackJournalAnchorPath(file));

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(codes(verification)).toContain("hash_mismatch");
  });

  it("EDIT the anchor itself is caught — its signature no longer authenticates", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    const anchorPath = capabilityPackJournalAnchorPath(file);
    const anchor = JSON.parse(await readFile(anchorPath, "utf8")) as Record<string, unknown>;
    await writeFile(anchorPath, JSON.stringify({ ...anchor, length: 1 }, null, 2), "utf8");

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("did not authenticate");
  });

  it("RE-LINK: truncate, then try to append again — the write is REFUSED, not laundered", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    const entries = await readLines(file);
    await writeLines(file, entries.slice(0, 1));

    await expect(
      journal.append({ kind: "verify_completed", installId: "skillpack_install_gate_cmp_005", packId: "local.pack" })
    ).rejects.toThrow(/Refusing to append to corrupt capability-pack journal/);

    // A fresh reader (no in-memory high-water mark) still reports the break: the anchor was not advanced.
    const reread = await new FileCapabilityPackMutationJournal(file).verify();
    expect(reread.ok).toBe(false);
    expect(codes(reread)).toEqual(["length_anchor_mismatch"]);
  });

  it("an anchor that LAGS the journal by one entry is a prefix, not a break (the crash window)", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 3);
    const entries = await readLines(file);
    const lagging = makeAuditChainAnchor({
      length: 2,
      headHash: entries[1]!.hash,
      headEntryId: entries[1]!.id
    });
    await writeFile(capabilityPackJournalAnchorPath(file), `${JSON.stringify(lagging, null, 2)}\n`, "utf8");

    const verification = await journal.verify();
    expect(verification.ok).toBe(true);
    expect(verification.issues).toEqual([]);
  });

  /**
   * RETIRED ASSERTION, ROUND 2. This test used to end `expect(verification.ok).toBe(true); ... 
   * expect(verification.issues).toEqual([])` under the title "a PRE-ANCHOR journal written by the pin
   * build STILL VERIFIES, with no anchor beside it", and it was the first cut's back-compat guarantee.
   * It encoded the defect: "still verifies" is exactly what a verifier then reproduced on the fixed
   * binary with one shell op (`sed -i '' '$d' journal.jsonl` on a pin-build journal -> "verified,
   * Entries: 1, exit 0"). A journal nothing has ever committed a height for cannot be verified, and the
   * product must say so. `ok` — "no break was detected" — is still true, because nothing here is
   * broken and the install must still be able to append; `attested` is the claim that is now false.
   */
  it("a PRE-ANCHOR journal written by the pin build is UNANCHORED, not verified", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");

    const verification = await new FileCapabilityPackMutationJournal(file).verify();
    expect(verification.entries).toHaveLength(2);
    expect(verification.entries.map((entry) => entry.kind)).toEqual(["install_recorded", "apply_completed"]);
    expect(verification.entries.every((entry) => entry.anchored === undefined)).toBe(true);
    expect(verification.ok).toBe(true); // no break: there is no commitment here to break
    expect(verification.attested).toBe(false); // ...and therefore nothing to verify, either
    expect(verification.issues).toEqual([]);
    expect(verification.height.kind).toBe("unanchored");
    expect(verification.height.kind === "unanchored" && verification.height.message).toContain(
      "integrity cannot be established for entries written before anchoring"
    );
  });

  it("PROBE F — the filed attack on a PRE-UPGRADE journal: truncate the tail, get UNANCHORED not verified", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const entries = await readLines(file);
    expect(entries[1]!.kind).toBe("apply_completed");
    await writeLines(file, entries.slice(0, 1)); // one shell op: sed -i '' '$d' journal.jsonl

    const verification = await new FileCapabilityPackMutationJournal(file).verify();
    expect(verification.entries).toHaveLength(1);
    // Nothing on disk can PROVE this truncation — there was never a commitment to compare against.
    // What the product must not do is claim otherwise, and before this fix it printed "verified".
    expect(verification.attested).toBe(false);
    expect(verification.height.kind).toBe("unanchored");
  });

  /**
   * RETIRED ASSERTION, ROUND 2. Previously "a missing journal in a fresh workspace STILL VERIFIES —
   * nothing was ever anchored", asserting `ok === true` and stopping there. The filed defect's third
   * bullet is `delete the whole journal.jsonl -> "verified", Entries: 0`; the first cut only caught it
   * while the sidecar survived, so `rm journal.jsonl journal.jsonl.anchor` still printed "verified,
   * Entries: 0, exit 0". A deleted journal and a never-written one are the same bytes. Neither can be
   * attested, and saying "verified" about the pair is saying it about the attack.
   */
  it("a missing journal — fresh workspace or deleted, they are the same bytes — is UNANCHORED", async () => {
    const file = await newJournalPath();

    const verification = await new FileCapabilityPackMutationJournal(file).verify();
    expect(verification.entries).toEqual([]);
    expect(verification.ok).toBe(true); // an empty workspace is not corrupt, and must be appendable
    expect(verification.attested).toBe(false);
    expect(verification.height.kind).toBe("unanchored");
    expect(verification.height.kind === "unanchored" && verification.height.message).toContain(
      "neither can be attested"
    );
  });

  it("ADOPTION: the first mutating verb anchors a pre-anchor journal at its current height, and says so", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);

    const appended = await journal.appendEntry({
      kind: "verify_completed",
      installId: "skillpack_install_623f388a-2823-4fcc-9350-bdba89afc7b9",
      packId: "local.pack",
      actor: "omega-cli",
      payload: { ok: true }
    });
    expect(appended.adopted).toEqual({ committedHeight: 3, preAnchorEntries: 2 });

    const verification = await journal.verify();
    expect(verification.attested).toBe(true);
    expect(verification.height).toEqual({ kind: "anchored", committedHeight: 3, preAnchorEntries: 2, witnessed: true, corroborated: false });

    // ...and from this moment the filed attack IS provable on the very same journal.
    await writeLines(file, (await readLines(file)).slice(0, 2));
    const truncated = await journal.verify();
    expect(truncated.ok).toBe(false);
    expect(codes(truncated)).toEqual(["length_anchor_mismatch"]);
  });

  it("an adopted journal keeps reporting how many entries predate its anchor — anchoring is not retroactive", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);
    await journal.append({ kind: "verify_completed", installId: "i", packId: "p", payload: {} });
    await journal.append({ kind: "verify_completed", installId: "i", packId: "p", payload: {} });

    const verification = await journal.verify();
    expect(verification.height).toEqual({ kind: "anchored", committedHeight: 4, preAnchorEntries: 2, witnessed: true, corroborated: false });
  });

  /**
   * STRENGTHENED, ROUND 3 — and the assertion it replaces is quoted here because it encoded a residual
   * this lane was sent to remove, not a behaviour worth keeping. Round 2 ended this test with
   * `expect(verification.height.kind).toBe("unanchored")` and its commit message named the gap: "with
   * only journal.jsonl and its sidecar, nothing can distinguish a laundered journal from a genuine
   * pre-anchor one, so PROBE A's attacker can still run a legitimate verb afterwards to re-adopt the
   * shortened journal". There is now a third durable record, so this state IS distinguishable: the
   * witness survives both the stripped entries and the deleted sidecar, and the answer is a BREAK.
   */
  it("PROBE A — a MIXED journal, stripped of its anchored entries and its sidecar, is a BREAK (was: unanchored)", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);
    await journal.append({ kind: "verify_completed", installId: "i", packId: "p", payload: { step: 1 } });
    await journal.append({ kind: "verify_completed", installId: "i", packId: "p", payload: { step: 2 } });
    expect((await journal.verify()).attested).toBe(true);

    // grep -v '"anchored":true' journal.jsonl > tmp && mv tmp journal.jsonl && rm journal.jsonl.anchor
    await writeLines(file, (await readLines(file)).filter((entry) => entry.anchored !== true));
    await rm(capabilityPackJournalAnchorPath(file));

    const verification = await journal.verify();
    expect(verification.entries).toHaveLength(2);
    expect(verification.attested).toBe(false); // was: ok true, printed "verified, Entries: 2"
    expect(verification.height.kind).toBe("broken"); // round 2: "unanchored"
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("has been under a signed height commitment since");
    // ...and the re-adoption round 2 could not deny is now denied: --anchor will not sign over a break.
    expect((await journal.anchor()).kind).toBe("refused");
  });

  it("REMOVING THE ANCHOR FILE is itself a break on any journal that has ever been anchored", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);
    await journal.append({ kind: "verify_completed", installId: "i", packId: "p", payload: {} });

    await rm(capabilityPackJournalAnchorPath(file));

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("signed height anchor is missing from disk");
    // ...and the writer will not append over a reported break, so it cannot be laundered by a verb.
    await expect(journal.append({ kind: "verify_completed", installId: "i", packId: "p", payload: {} })).rejects.toThrow(
      /Refusing to append to corrupt capability-pack journal/
    );
  });

  it("EXPLICIT ADOPTION: --anchor adopts an unanchored journal, and REFUSES to anchor over a reported break", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);

    expect(await journal.anchor()).toEqual({ kind: "adopted", committedHeight: 2, preAnchorEntries: 2 });
    expect((await journal.verify()).attested).toBe(true);
    expect(await journal.anchor()).toEqual({ kind: "already_anchored", committedHeight: 2, preAnchorEntries: 2 });

    // Now truncate. The break is reported — and --anchor must not be the one-flag way to erase it.
    await writeLines(file, (await readLines(file)).slice(0, 1));
    const refused = await journal.anchor();
    expect(refused.kind).toBe("refused");
    expect(refused.kind === "refused" && refused.reason).toContain("anchoring over a reported break would erase the report");
    expect((await journal.verify()).ok).toBe(false);
  });

  it("EXPLICIT ADOPTION refuses an empty journal — a commitment to height 0 commits to nothing", async () => {
    const file = await newJournalPath();

    const refused = await new FileCapabilityPackMutationJournal(file).anchor();
    expect(refused.kind).toBe("refused");
    expect(refused.kind === "refused" && refused.reason).toContain("no entries to anchor");
  });

  it("KEYED mode: truncation is caught and an unkeyed forged anchor is rejected", async () => {
    const key = Buffer.from("c0ffee".repeat(10) + "ab", "hex"); // 32-byte writer-held secret
    const file = await newJournalPath();
    const journal = await seed(file, 2, key);
    const entries = await readLines(file);
    await writeLines(file, entries.slice(0, 1));

    const truncated = await journal.verify();
    expect(truncated.ok).toBe(false);
    expect(codes(truncated)).toEqual(["length_anchor_mismatch"]);

    // An actor who cannot read the key can only forge an UNKEYED anchor over the shortened journal.
    const forged = makeAuditChainAnchor({ length: 1, headHash: entries[0]!.hash, headEntryId: entries[0]!.id });
    await writeFile(capabilityPackJournalAnchorPath(file), `${JSON.stringify(forged, null, 2)}\n`, "utf8");

    const afterForgery = await journal.verify();
    expect(afterForgery.ok).toBe(false);
    expect(afterForgery.issues[0]!.message).toContain("did not authenticate");
  });
});

/**
 * ROUND 3 — THE DOWNGRADE. The round-2 build brought every install under a commitment, and left one
 * label wrong: on a journal that HAS been anchored, `rm journal.jsonl.anchor` reported
 *
 *     Capability-pack journal: unanchored
 *     Height: unanchored — All 2 entries predate this journal's height anchor ...   exit=1
 *
 * which is the report of an install that never upgraded. Non-zero, so nobody is silently lied to — and
 * still wrong, because the next step works: truncate the tail and run the product's own remedy.
 * Measured on the round-2 binary, through `node packages/cli/dist/index.js`:
 *
 *     sed -i '' '$d' journal.jsonl && omega capability-packs journal --anchor
 *       -> "Anchored this journal at its current height (1)."
 *          "Capability-pack journal: verified / Entries: 1 / Height: anchored at 1"   exit=0
 *
 * The `apply_completed` record is gone and the product says verified. The gap is that an ADOPTED
 * journal — one whose entries all predate anchoring, which is every install that upgraded — carries no
 * `anchored` marker anywhere, so deleting the sidecar restores the exact bytes of a never-anchored one.
 * These cases pin the third durable record that makes those two states distinguishable, and the last
 * two pin what it still cannot do.
 */
describe("capability-pack journal — an install that has been anchored cannot become un-anchored", () => {
  it("THE RESIDUAL: adopted journal -> rm the anchor -> BREAK, not a downgrade to unanchored", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);
    expect((await journal.anchor()).kind).toBe("adopted");
    expect((await journal.verify()).attested).toBe(true);

    await rm(capabilityPackJournalAnchorPath(file)); // one shell op: rm journal.jsonl.anchor

    const verification = await journal.verify();
    expect(verification.height.kind).toBe("broken"); // round 2: "unanchored"
    expect(verification.ok).toBe(false);
    expect(verification.attested).toBe(false);
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("has been under a signed height commitment since");
    expect(verification.issues[0]!.message).toContain("cannot return to \"unanchored\" by deleting a file");
  });

  it("NEVER anchored stays UNANCHORED — the break is evidence, not a default", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");

    const verification = await new FileCapabilityPackMutationJournal(file).verify();
    expect(verification.height.kind).toBe("unanchored");
    expect(verification.ok).toBe(true); // still appendable: every field install must record its next mutation
    expect(verification.attested).toBe(false);
    // ...and an empty workspace, which is the same bytes as a deleted journal, is also not a break.
    const fresh = await new FileCapabilityPackMutationJournal(await newJournalPath()).verify();
    expect(fresh.height.kind).toBe("unanchored");
    expect(fresh.ok).toBe(true);
  });

  it("adopted journal -> truncate the tail -> BREAK naming the entry that vanished", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);
    await journal.anchor();

    await writeLines(file, (await readLines(file)).slice(0, 1)); // sed -i '' '$d' journal.jsonl

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("the 1 newest entry was removed");
  });

  it("THE LAUNDERING: rm the anchor, truncate, re-anchor at the shorter height -> still a BREAK", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);
    await journal.anchor();
    const original = await readLines(file);

    await rm(capabilityPackJournalAnchorPath(file));
    await writeLines(file, original.slice(0, 1));

    // The product's own remedy is not the attacker's remedy: --anchor refuses over a reported break.
    const refused = await journal.anchor();
    expect(refused.kind).toBe("refused");
    expect((await journal.verify()).ok).toBe(false);

    // ...and neither is hand-writing the sidecar the refused verb would have written.
    const forged = makeAuditChainAnchor({ length: 1, headHash: original[0]!.hash, headEntryId: original[0]!.id });
    await writeFile(capabilityPackJournalAnchorPath(file), `${JSON.stringify(forged, null, 2)}\n`, "utf8");
    const afterForgery = await journal.verify();
    expect(afterForgery.ok).toBe(false);
    expect(afterForgery.attested).toBe(false);
    expect(afterForgery.issues[0]!.message).toContain("already been committed to 2");
    // ...and the writer refuses to advance from the shorter height even when called directly.
    await expect(journal.append({ kind: "verify_completed", installId: "i", packId: "p", payload: {} })).rejects.toThrow(
      /Refusing to append to corrupt capability-pack journal/
    );
  });

  it("SELF-ATTACK, another encoding of \"remove the anchor\": empty it, blank it, or replace it with {}", async () => {
    for (const replacement of ["", "   \n", "{}", "null", "not json at all"]) {
      const file = await newJournalPath();
      await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
      const journal = new FileCapabilityPackMutationJournal(file);
      await journal.anchor();

      await writeFile(capabilityPackJournalAnchorPath(file), replacement, "utf8");

      const verification = await journal.verify();
      expect(verification.ok, `anchor replaced with ${JSON.stringify(replacement)}`).toBe(false);
      expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    }
  });

  /**
   * THE EXISTING INSTALL, RE-DECIDED (round 3 -> round 7). Round 3 wrote this case as "a standing anchor
   * and no witness is what the round-2 build leaves, so the first read by THIS build latches the fact",
   * and asserted `attested: true` on that state. Round 7 calls the same bytes a break, because the latch
   * that made them pass is the step an attacker uses: `rm journal.jsonl.witness` beside a rolled-back
   * journal leaves EXACTLY this shape, and the verifier cannot tell the two apart — so it must not bless
   * either. The population that pays for this is empty: `commitCapabilityPackJournalHeight` is the only
   * writer of an anchor over this journal and it records a witness in the same call, and no released
   * build has ever written an anchor here at all.
   *
   * The end state is unchanged. Deleting BOTH files still lands on `unanchored` (the residual named at
   * the bottom of this file); all that moves is the intermediate state, from "verified" to "broken".
   */
  it("SELF-ATTACK, the EXISTING install: a standing anchor with no witness beside it is a BREAK on sight", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);
    await journal.anchor();
    // Exactly what the round-2 build leaves on disk: a standing anchor, and no witness beside it.
    await rm(capabilityPackJournalWitnessPath(file));

    const witnessGone = await journal.verify();
    expect(witnessGone.height.kind).toBe("broken"); // round 3: "anchored", attested true after the latch
    expect(witnessGone.attested).toBe(false);

    // Deleting the anchor as well does NOT restore a pass: it lands on the declared two-file residual,
    // which is an alarm and a non-zero exit, never "verified".
    await rm(capabilityPackJournalAnchorPath(file));

    const verification = await journal.verify();
    expect(verification.height.kind).toBe("unanchored");
    expect(verification.attested).toBe(false);
  });

  it("SELF-ATTACK: rewrite the journal at the SAME height and sign a fresh anchor over it", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 3);
    const replacement = await readLines(await (async () => {
      const other = await newJournalPath();
      await seed(other, 3);
      return other;
    })());

    await rm(capabilityPackJournalAnchorPath(file));
    await writeLines(file, replacement); // same length, a perfectly self-consistent chain
    const forged = makeAuditChainAnchor({
      length: 3,
      headHash: replacement[2]!.hash,
      headEntryId: replacement[2]!.id
    });
    await writeFile(capabilityPackJournalAnchorPath(file), `${JSON.stringify(forged, null, 2)}\n`, "utf8");

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.issues[0]!.message).toContain("not the witnessed head");
  });

  /**
   * THE CRASH WINDOW, FROM THE OTHER SIDE. The anchor is written before the witness, so a crash between
   * them leaves a witness one entry BEHIND the anchor — and a witness that is merely PRESENT would be
   * reported as protection while covering a lower height than the anchor claims. Delete the newest entry
   * and re-sign the anchor down to the witnessed height and everything lines up: chain links, anchor
   * extends, witness satisfied. So `witnessed` means CURRENT, and the verifier's own latch advances a
   * lagging witness the first time it authenticates the anchor.
   */
  it("SELF-ATTACK: make the anchor — or the witness — UNREADABLE instead of deleting it", async () => {
    for (const target of ["anchor", "witness"] as const) {
      const file = await newJournalPath();
      await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
      const journal = new FileCapabilityPackMutationJournal(file);
      await journal.anchor();

      // `rm x && mkdir x` — a shape the reader cannot parse and must not crash on.
      const sidecar = target === "anchor" ? capabilityPackJournalAnchorPath(file) : capabilityPackJournalWitnessPath(file);
      await rm(sidecar);
      await mkdir(sidecar);

      const verification = await journal.verify();
      expect(verification.ok, target).toBe(false);
      expect(verification.attested, target).toBe(false);
      expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
      expect(verification.issues[0]!.message).toContain("could not be read (EISDIR)");
    }
  });

  it("SELF-ATTACK: a witness LEFT BEHIND the anchor is advanced, not accepted as cover", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 3);
    const entries = await readLines(file);
    const lagging = makeAuditChainAnchorWitness({ highWaterLength: 2, highWaterEntryId: entries[1]!.id });
    await writeFile(capabilityPackJournalWitnessPath(file), `${JSON.stringify(lagging, null, 2)}\n`, "utf8");

    const relatched = await journal.verify();
    expect(relatched.attested).toBe(true);
    expect(relatched.height.kind === "anchored" && relatched.height.witnessed).toBe(true); // advanced to 3

    // ...so the deletion that the lagging mark would have covered is a break again.
    await writeLines(file, entries.slice(0, 2));
    const forged = makeAuditChainAnchor({ length: 2, headHash: entries[1]!.hash, headEntryId: entries[1]!.id });
    await writeFile(capabilityPackJournalAnchorPath(file), `${JSON.stringify(forged, null, 2)}\n`, "utf8");

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.issues[0]!.message).toContain("already been committed to 3");
  });

  it("SELF-ATTACK: a FORGED witness is a break, and cannot be used to bless or to condemn quietly", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    const key = Buffer.from("deadbeef".repeat(8), "hex");
    // A witness signed under a key this journal does not use — the shape of an edited or planted one.
    const planted = makeAuditChainAnchorWitness({ highWaterLength: 99, highWaterEntryId: "nope" }, key);
    await writeFile(capabilityPackJournalWitnessPath(file), `${JSON.stringify(planted, null, 2)}\n`, "utf8");

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.issues[0]!.message).toContain("anchoring witness did not authenticate");
  });

  /**
   * THE TEST THAT ENCODED THE DEFECT (GATE-CMP-005, round 3 -> round 7). It is quoted whole, because the
   * program's rule is that a test which pins the defect is shown above what replaces it:
   *
   *     it("removing the WITNESS alone changes nothing: the anchor still stands, and the fact is re-recorded", async () => {
   *       const file = await newJournalPath();
   *       const journal = await seed(file, 2);
   *       await rm(capabilityPackJournalWitnessPath(file));
   *
   *       const relatched = await journal.verify();
   *       expect(relatched.attested).toBe(true);
   *       expect(relatched.height.kind === "anchored" && relatched.height.witnessed).toBe(true);
   *
   *       // ...so the attacker gains nothing by deleting it first: the anchor's loss is still a break.
   *       await rm(capabilityPackJournalAnchorPath(file));
   *       expect((await journal.verify()).ok).toBe(false);
   *     });
   *
   * "The attacker gains nothing" was measured against ONE attacker: the one who then deletes the anchor.
   * The attacker who deletes the witness in order to roll the journal and its anchor BACK gains
   * everything, and the assertion above is what he gains — `attested: true`, plus a freshly minted
   * witness at the rolled-back height. The claim the replacement makes is narrower and checkable:
   * removing the witness is a BREAK, and nothing re-records it.
   */
  it("removing the WITNESS alone is a BREAK — an anchored install cannot present as one that never was", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    await rm(capabilityPackJournalWitnessPath(file));

    const verification = await journal.verify();
    expect(verification.height.kind).toBe("broken");
    expect(verification.attested).toBe(false); // round 6 and earlier: true
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("anchoring witness that is written beside every anchor");

    // ...and the verifier does NOT re-create what it just called missing. The old latch did, which is
    // how the product came to manufacture the evidence for the height it had been rolled back to.
    await expect(readFile(capabilityPackJournalWitnessPath(file), "utf8")).rejects.toThrow(/ENOENT/);

    // The way back is restored bytes. Nothing here signs a replacement, and the product's own remedy
    // refuses too, because anchoring over a reported break would erase the report.
    expect((await journal.anchor()).kind).toBe("refused");
  });

  /**
   * THE FILED RESIDUAL, THROUGH THE PRODUCT'S OWN VERBS (round 6's recipe, one layer below the CLI).
   * Three plain file operations, no forging: save the journal and its anchor, let the install move on,
   * put the saved pair back, delete the witness. Every remaining rule lines up — the chain links, the
   * anchor authenticates, the journal extends it exactly — and the only thing that knows a taller
   * commitment ever stood here is the file the attacker deleted.
   */
  it("THE RESIDUAL: roll the journal AND its anchor back to an earlier height, rm the witness -> BREAK", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    const savedJournal = await readFile(file, "utf8");
    const savedAnchor = await readFile(capabilityPackJournalAnchorPath(file), "utf8");

    await journal.append({ kind: "rollback_completed", installId: "i", packId: "p", payload: {} });
    expect((await journal.verify()).height).toMatchObject({ kind: "anchored", committedHeight: 3 });

    await writeFile(file, savedJournal, "utf8");
    await writeFile(capabilityPackJournalAnchorPath(file), savedAnchor, "utf8");
    await rm(capabilityPackJournalWitnessPath(file));

    const verification = await journal.verify();
    expect(verification.entries).toHaveLength(2); // the rollback record is gone...
    expect(verification.attested).toBe(false); // ...and round 6 said "verified / anchored at 2 / exit 0"
    expect(verification.height.kind).toBe("broken");
  });

  /**
   * THE WRITER, NOT JUST THE READER. Every caller verifies first and is stopped by the break above, but
   * a height commitment that can be lowered by a direct call to the writer is a commitment with a
   * bypass — and this writer used to take that call: it read an absent witness, found nothing to
   * contradict it, signed a fresh anchor, and recorded a new witness at the shortened height.
   */
  it("the WRITER refuses to re-sign beside an anchor whose witness was deleted", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 3);
    const entries = await readLines(file);
    await rm(capabilityPackJournalWitnessPath(file));
    const anchorBefore = await readFile(capabilityPackJournalAnchorPath(file), "utf8");

    const committed = await commitCapabilityPackJournalHeight(file, entries.slice(0, 2));

    expect(committed?.length).not.toBe(2); // never a commitment to the shorter journal
    expect(await readFile(capabilityPackJournalAnchorPath(file), "utf8")).toBe(anchorBefore);
    await expect(readFile(capabilityPackJournalWitnessPath(file), "utf8")).rejects.toThrow(/ENOENT/);
  });

  /**
   * THE LIMIT, ASSERTED RATHER THAN CLAIMED AWAY. Two local files, two `rm`s. Nothing that lives on the
   * same disk as the journal can survive an actor who deletes everything beside it, and the honest
   * report for a journal with no surviving evidence of anchoring is `unanchored` — the same report a
   * genuine un-upgraded install gets, because on disk they are the same bytes. What this costs the
   * attacker is that the deletion is no longer ONE file, and that the state they land in is still not a
   * pass: exit 1, "unanchored", and the pre-anchor count in every later report.
   */
  it("THE RESIDUAL, NAMED: deleting BOTH the anchor and the witness still returns an install to unanchored", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);
    await journal.anchor();

    await rm(capabilityPackJournalAnchorPath(file));
    await rm(capabilityPackJournalWitnessPath(file));
    await writeLines(file, (await readLines(file)).slice(0, 1));

    const verification = await journal.verify();
    expect(verification.height.kind).toBe("unanchored");
    expect(verification.attested).toBe(false); // NOT a pass — the product cannot establish this journal
  });

  it("KEYED mode: the witness is keyed with the journal, so an unkeyed forgery does not authenticate", async () => {
    const key = Buffer.from("c0ffee".repeat(10) + "ab", "hex");
    const file = await newJournalPath();
    const journal = await seed(file, 2, key);
    expect((await journal.verify()).attested).toBe(true);

    const unkeyed = makeAuditChainAnchorWitness({ highWaterLength: 1, highWaterEntryId: "whatever" });
    await writeFile(capabilityPackJournalWitnessPath(file), `${JSON.stringify(unkeyed, null, 2)}\n`, "utf8");

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.issues[0]!.message).toContain("anchoring witness did not authenticate");
  });
});

/**
 * ROUND 4 — A COMMITMENT TO ZERO IS NOT A COMMITMENT.
 *
 * Round 3 made the LOSS of the anchor a break. Attacking that mechanism turned up the one anchor shape
 * the verifier still read as attestation while three sibling rules in the same file read it as nothing:
 * `length: 0`. `auditChainExtendsAnchor` is vacuously true at height zero, so a signed zero-height
 * anchor satisfied the height rule over a journal of ANY height — truncated, or deleted outright.
 *
 * Measured on the SHIPPED v8 binary (`node packages/cli/dist/index.js`, er/v8-integration @ 9d253fe4):
 *
 *     rm journal.jsonl ; cat > journal.jsonl.anchor <<'F'
 *     {"version":"omega-audit-anchor/v1","length":0,"headHash":null,"headEntryId":"",
 *      "writtenAt":"2026-09-13T00:00:00.000Z","signature":"e66ae23769c84f6e...640424"}
 *     F
 *     omega capability-packs journal
 *       -> "Capability-pack journal: verified"
 *          "Entries: 0"
 *          "Height: anchored at 0"                                  exit=0   attested: true
 *
 * That is the filed defect's own text ("delete the whole journal.jsonl -> 'verified', Entries: 0")
 * restored on the fixed binary. The file is CONTENT-INDEPENDENT: no head hash, no entry id, nothing read
 * from the journal — one constant that verifies over every install, which is what separates it from the
 * height-matched forgery the unkeyed threat model already admits. It lands on every journal with no
 * witness beside it: every install not yet anchored, and any anchored one after `rm *.witness`.
 */
describe("capability-pack journal — a zero-height anchor is a plant, not an attestation", () => {
  /** The constant, built the way an attacker would: no knowledge of any journal. */
  function zeroHeightAnchor(key?: Buffer): string {
    return `${JSON.stringify(makeAuditChainAnchor({ length: 0, headHash: null, headEntryId: "" }, key), null, 2)}\n`;
  }

  it("THE NEIGHBOUR: journal DELETED + a constant zero-height anchor -> BREAK, not 'verified / Entries: 0'", async () => {
    const file = await newJournalPath();
    await writeFile(capabilityPackJournalAnchorPath(file), zeroHeightAnchor(), "utf8");

    const verification = await new FileCapabilityPackMutationJournal(file).verify();
    expect(verification.height.kind).toBe("broken"); // shipped v8: "anchored", committedHeight 0
    expect(verification.ok).toBe(false);
    expect(verification.attested).toBe(false); // shipped v8: true
    expect(codes(verification)).toEqual(["length_anchor_mismatch"]);
    expect(verification.issues[0]!.message).toContain("committing to 0 entries");
    expect(verification.issues[0]!.message).toContain("planted or corrupted");
  });

  it("a zero-height anchor over a journal that still HAS entries is a break too", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    await writeFile(capabilityPackJournalAnchorPath(file), zeroHeightAnchor(), "utf8");

    const verification = await new FileCapabilityPackMutationJournal(file).verify();
    expect(verification.height.kind).toBe("broken");
    expect(verification.attested).toBe(false);
    expect(verification.issues[0]!.message).toContain("beside a journal of 2");
  });

  it("the whole laundering sequence: adopt, rm the witness, truncate, plant the constant -> BREAK", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    const journal = new FileCapabilityPackMutationJournal(file);
    expect((await journal.anchor()).kind).toBe("adopted");

    await rm(capabilityPackJournalWitnessPath(file));
    await writeLines(file, (await readLines(file)).slice(0, 1)); // drop `apply_completed`
    await writeFile(capabilityPackJournalAnchorPath(file), zeroHeightAnchor(), "utf8");

    const verification = await journal.verify();
    expect(verification.attested).toBe(false); // shipped v8: true, "Height: anchored at 0", exit 0
    expect(verification.height.kind).toBe("broken");
    // ...and the product's own remedy will not sign over it.
    expect((await journal.anchor()).kind).toBe("refused");
  });

  it("a break, never a quiet downgrade: the anchor is PRESENT and authentic, so its message says so", async () => {
    const file = await newJournalPath();
    await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
    await writeFile(capabilityPackJournalAnchorPath(file), zeroHeightAnchor(), "utf8");

    const verification = await new FileCapabilityPackMutationJournal(file).verify();
    // Not the "no anchor stands beside it" wording — that would send an operator looking for a missing
    // file when the problem is a file that is there and should not be.
    expect(verification.issues[0]!.message).not.toContain("no anchor stands beside it");
    expect(verification.issues[0]!.message).toContain("Remove the anchor file beside this journal");
  });

  it("KEYED mode: the same constant is an unkeyed forgery, and does not authenticate at all", async () => {
    const key = Buffer.from("c0ffee".repeat(10) + "ab", "hex");
    const file = await newJournalPath();
    const journal = await seed(file, 2, key);
    await writeFile(capabilityPackJournalAnchorPath(file), zeroHeightAnchor(), "utf8");

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.issues[0]!.message).toContain("did not authenticate");
  });

  it("the WRITER will not create the artifact the verifier calls a plant", async () => {
    const file = await newJournalPath();
    await mkdir(path.dirname(file), { recursive: true });
    expect(await commitCapabilityPackJournalHeight(file, [])).toBeUndefined();
    await expect(readFile(capabilityPackJournalAnchorPath(file), "utf8")).rejects.toThrow(/ENOENT/);
    // ...which is also what `anchor()` on an empty workspace has always reported.
    expect((await new FileCapabilityPackMutationJournal(file).anchor()).kind).toBe("refused");
  });

  /**
   * THE SHAPES AROUND IT. `parseAnchor` already refuses a negative, fractional or non-numeric `length`,
   * so zero was the single value that parsed as a legitimate integer and meant nothing. Pinned here
   * because "one spelling of the attack" is how three of these rounds went wrong: the rule has to be
   * "height zero is not a commitment", not "this one file is bad".
   */
  it("the neighbouring spellings stay INVALID, and none of them crashes the verifier", async () => {
    for (const length of [-1, 1.5, "0", null]) {
      const file = await newJournalPath();
      await writeFile(file, LEGACY_PIN_JOURNAL, "utf8");
      const body = {
        version: "omega-audit-anchor/v1",
        length,
        headHash: null,
        headEntryId: "",
        writtenAt: "2026-09-13T00:00:00.000Z"
      };
      // Signed CORRECTLY, so the only thing that can reject it is the length check itself — a bogus
      // signature would have produced the same "did not authenticate" wording and proved nothing.
      const signature = keyedDigestHex(stableJson(body));
      await writeFile(capabilityPackJournalAnchorPath(file), `${JSON.stringify({ ...body, signature })}\n`, "utf8");
      const verification = await new FileCapabilityPackMutationJournal(file).verify();
      expect(verification.ok, `length: ${JSON.stringify(length)}`).toBe(false);
      expect(verification.issues[0]!.message, `length: ${JSON.stringify(length)}`).toContain("is malformed");
    }
  });
});

/**
 * ROUND 7, THE ATTACKER BEHIND THE ONE THE ROW NAMED — THE COORDINATED ROLLBACK.
 *
 * Making the witness's deletion a break closes the recipe as filed. It does nothing to the actor who
 * deletes NOTHING: save all three files, let the install move on, put all three back. Measured through
 * the real CLI on the build that had just fixed the deletion (er/r7 @ e68feeb7):
 *
 *     install --apply                       -> verified / Entries: 2 / anchored at 2   exit 0
 *     cp journal.jsonl journal.jsonl.anchor journal.jsonl.witness save/
 *     rollback --apply                      -> verified / Entries: 3 / anchored at 3   exit 0
 *     cp save/* .                           (no rm at all)
 *     capability-packs journal              -> verified / Entries: 2 / anchored at 2   exit 0
 *
 * Every local rule agrees, because "local" is exactly the set of bytes that were restored. The record
 * that refuses it has to live where a `cp` inside the workspace does not reach — under the machine-global
 * Omega home, injected by the CLI (`connectHomeDir`, `OMEGA_HOME`-aware) and never resolved by core.
 *
 * ABSENCE IS NOT A BREAK. A workspace that moved, was cloned, or was checked out on another machine has
 * no record there and never did; a verifier that broke on that would be a fix reverted off a ship. It is
 * REPORTED instead, on the `anchored` state and in the CLI's own output.
 */
describe("capability-pack journal — the off-site record a cp inside the workspace cannot reach", () => {
  async function newCorroborationDir(): Promise<string> {
    return mkdtemp(path.join(tmpdir(), "omega-pack-journal-offsite-"));
  }

  /** Seed through the product's own writer, with the off-site record wired exactly as the CLI wires it. */
  async function seedCorroborated(file: string, dir: string, count = 2): Promise<FileCapabilityPackMutationJournal> {
    const journal = new FileCapabilityPackMutationJournal(file, undefined, dir);
    for (let index = 0; index < count; index += 1) {
      await journal.append({
        kind: index === 0 ? "install_recorded" : "apply_completed",
        installId: "skillpack_install_gate_cmp_005",
        packId: "local.pack",
        actor: "omega-cli",
        payload: { step: index }
      });
    }
    return journal;
  }

  it("THE NEIGHBOUR: restore journal + anchor + witness together from an earlier copy -> BREAK", async () => {
    const dir = await newCorroborationDir();
    const file = await newJournalPath();
    const journal = await seedCorroborated(file, dir, 2);
    const saved = {
      journal: await readFile(file, "utf8"),
      anchor: await readFile(capabilityPackJournalAnchorPath(file), "utf8"),
      witness: await readFile(capabilityPackJournalWitnessPath(file), "utf8")
    };

    await journal.append({ kind: "rollback_completed", installId: "i", packId: "p", payload: {} });
    expect((await journal.verify()).height).toMatchObject({ kind: "anchored", committedHeight: 3 });

    // Three writes, nothing deleted, every restored byte genuine.
    await writeFile(file, saved.journal, "utf8");
    await writeFile(capabilityPackJournalAnchorPath(file), saved.anchor, "utf8");
    await writeFile(capabilityPackJournalWitnessPath(file), saved.witness, "utf8");

    const verification = await journal.verify();
    expect(verification.entries).toHaveLength(2);
    expect(verification.attested).toBe(false); // without the off-site record: "verified / anchored at 2"
    expect(verification.height.kind).toBe("broken");
    expect(verification.issues[0]!.message).toContain("already been committed to 3");
    expect(verification.issues[0]!.message).toContain("off-site under the Omega home");
    // ...and the writer will not advance from the rolled-back height either.
    await expect(journal.append({ kind: "verify_completed", installId: "i", packId: "p", payload: {} })).rejects.toThrow(
      /Refusing to append to corrupt capability-pack journal/
    );
  });

  it("the off-site record survives deleting BOTH files beside the journal — the two-file residual closes", async () => {
    const dir = await newCorroborationDir();
    const file = await newJournalPath();
    const journal = await seedCorroborated(file, dir, 2);

    await rm(capabilityPackJournalAnchorPath(file));
    await rm(capabilityPackJournalWitnessPath(file));

    const verification = await journal.verify();
    expect(verification.height.kind).toBe("broken"); // with no off-site record: "unanchored"
    expect(verification.issues[0]!.message).toContain("recorded off-site under the Omega home");
  });

  it("ABSENCE IS NOT A BREAK: a journal with no record on this machine still verifies, and SAYS it has none", async () => {
    const dir = await newCorroborationDir();
    const file = await newJournalPath();
    await seedCorroborated(file, dir, 2);

    // A different machine: same bytes, a home directory that has never seen this journal.
    const elsewhere = new FileCapabilityPackMutationJournal(file, undefined, await newCorroborationDir());
    const verification = await elsewhere.verify();
    expect(verification.attested).toBe(true);
    expect(verification.height).toMatchObject({ kind: "anchored", corroborated: false });
    // ...and a READ does not mint one. Verifying again reports the same missing corroboration rather
    // than manufacturing a commitment to whatever height the journal happens to have right now.
    expect((await elsewhere.verify()).height).toMatchObject({ corroborated: false });
    // The next MUTATION adopts it, which is the same adoption story the anchor itself tells.
    await elsewhere.append({ kind: "verify_completed", installId: "i", packId: "p", payload: {} });
    expect((await elsewhere.verify()).height).toMatchObject({ corroborated: true });
  });

  it("a MOVED workspace is not a break: the record is keyed by path AND by the journal's identity", async () => {
    const dir = await newCorroborationDir();
    const file = await newJournalPath();
    await seedCorroborated(file, dir, 2);
    const moved = path.join(await mkdtemp(path.join(tmpdir(), "omega-pack-journal-moved-")), "journal.jsonl");
    for (const suffix of ["", ".anchor", ".witness"]) {
      await writeFile(`${moved}${suffix}`, await readFile(`${file}${suffix}`, "utf8"), "utf8");
    }

    const verification = await new FileCapabilityPackMutationJournal(moved, undefined, dir).verify();
    expect(verification.attested).toBe(true);
    expect(verification.height).toMatchObject({ kind: "anchored", corroborated: false });
  });

  it("a wipe-and-reinstall at the SAME path is not a break: a new journal keys a new record", async () => {
    const dir = await newCorroborationDir();
    const file = await newJournalPath();
    await seedCorroborated(file, dir, 3);

    await rm(file);
    await rm(capabilityPackJournalAnchorPath(file));
    await rm(capabilityPackJournalWitnessPath(file));
    const reinstalled = await seedCorroborated(file, dir, 2);

    const verification = await reinstalled.verify();
    expect(verification.attested).toBe(true);
    expect(verification.height).toMatchObject({ kind: "anchored", committedHeight: 2, corroborated: true });
  });

  it("a FORGED off-site record is a break, not a silent pass and not a quiet condemnation", async () => {
    const dir = await newCorroborationDir();
    const file = await newJournalPath();
    const journal = await seedCorroborated(file, dir, 2);
    const entries = await readLines(file);
    const recordPath = auditChainOffsiteWitnessPath(
      dir,
      await resolveLedgerPathForOffsiteWitness(file),
      entries[0]!.hash
    );
    const planted = makeAuditChainAnchorWitness(
      { highWaterLength: 9, highWaterEntryId: "nope" },
      Buffer.from("deadbeef".repeat(8), "hex")
    );
    await writeFile(recordPath, `${JSON.stringify(planted, null, 2)}\n`, "utf8");

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.issues[0]!.message).toContain("off-site anchoring record did not authenticate");
  });

  it("an UNREADABLE off-site record is a break, and does not crash the verifier", async () => {
    const dir = await newCorroborationDir();
    const file = await newJournalPath();
    const journal = await seedCorroborated(file, dir, 2);
    const entries = await readLines(file);
    const recordPath = auditChainOffsiteWitnessPath(
      dir,
      await resolveLedgerPathForOffsiteWitness(file),
      entries[0]!.hash
    );
    await rm(recordPath);
    await mkdir(recordPath);

    const verification = await journal.verify();
    expect(verification.ok).toBe(false);
    expect(verification.issues[0]!.message).toContain("could not be read (EISDIR)");
  });

  /**
   * THE LIMIT, ASSERTED RATHER THAN CLAIMED AWAY. The same hand that rewrites the workspace can usually
   * reach the user's home directory. Deleting the off-site record returns the coordinated rollback to
   * undetectable — one more place and one more deliberate step, not a proof. What the product must not
   * do is imply otherwise, so the state it lands in reports `corroborated: false` and the CLI prints
   * what that costs. Real evidence against a fully local actor needs the writer-held key (HMAC) or an
   * off-BOX witness, neither of which this product has.
   */
  it("THE RESIDUAL, NAMED: reach the Omega home too and the rollback is undetectable again — but it SAYS so", async () => {
    const dir = await newCorroborationDir();
    const file = await newJournalPath();
    const journal = await seedCorroborated(file, dir, 2);
    const entries = await readLines(file);
    const saved = {
      journal: await readFile(file, "utf8"),
      anchor: await readFile(capabilityPackJournalAnchorPath(file), "utf8"),
      witness: await readFile(capabilityPackJournalWitnessPath(file), "utf8")
    };
    await journal.append({ kind: "rollback_completed", installId: "i", packId: "p", payload: {} });

    await writeFile(file, saved.journal, "utf8");
    await writeFile(capabilityPackJournalAnchorPath(file), saved.anchor, "utf8");
    await writeFile(capabilityPackJournalWitnessPath(file), saved.witness, "utf8");
    await rm(auditChainOffsiteWitnessPath(dir, await resolveLedgerPathForOffsiteWitness(file), entries[0]!.hash));

    const verification = await journal.verify();
    expect(verification.attested).toBe(true); // the bound, measured rather than asserted away
    // ...and it does not pretend the off-site half is standing, nor quietly mint a replacement at the
    // rolled-back height, which is what a verifier that records on read would have done.
    expect(verification.height).toMatchObject({ kind: "anchored", corroborated: false });
    expect((await journal.verify()).height).toMatchObject({ corroborated: false });
  });
});

/**
 * ROUND 7, SELF-ATTACK ON ROUND 7. The rule "a missing witness is a break" is only as good as the
 * definition of "missing", and this program has been caught by that gap before: round 4 called a
 * zero-height ANCHOR a plant while three sibling rules in the same mechanism read the same value as
 * nothing. `witnessBreak` was one of those siblings — "a commitment to height 0 commits to nothing;
 * nothing can contradict it" — and making absence a break turned that shrug into a bypass, because a
 * zero-height witness is PRESENT. Measured on the build that had just closed the filed residual, with
 * the off-site record removed (its declared bound):
 *
 *     roll journal + anchor back to height 2, plant a signed zero-height witness
 *       -> "Capability-pack journal: verified / Entries: 2 / Height: anchored at 2"   exit 0
 *     run it again -> the latch had ADVANCED the plant to height 2.
 */
describe("capability-pack journal — a zero-height anchoring RECORD is a plant too", () => {
  function zeroHeightWitness(key?: Buffer): string {
    return `${JSON.stringify(makeAuditChainAnchorWitness({ highWaterLength: 0, highWaterEntryId: "" }, key), null, 2)}\n`;
  }

  it("THE SELF-ATTACK: roll back to an earlier height and plant a zero-height witness -> BREAK", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    const saved = {
      journal: await readFile(file, "utf8"),
      anchor: await readFile(capabilityPackJournalAnchorPath(file), "utf8")
    };
    await journal.append({ kind: "rollback_completed", installId: "i", packId: "p", payload: {} });

    await writeFile(file, saved.journal, "utf8");
    await writeFile(capabilityPackJournalAnchorPath(file), saved.anchor, "utf8");
    await writeFile(capabilityPackJournalWitnessPath(file), zeroHeightWitness(), "utf8");

    const verification = await journal.verify();
    expect(verification.attested).toBe(false); // before this rule: "verified / anchored at 2", exit 0
    expect(verification.height.kind).toBe("broken");
    expect(verification.issues[0]!.message).toContain("committing to 0 entries");
    // ...and the plant is NOT repaired into a real commitment by the verifier that found it.
    expect(JSON.parse(await readFile(capabilityPackJournalWitnessPath(file), "utf8")).highWaterLength).toBe(0);
  });

  it("a zero-height witness is a plant in every arrangement of the files, and says the same thing", async () => {
    for (const arrangement of ["anchor present", "anchor deleted"] as const) {
      const file = await newJournalPath();
      const journal = await seed(file, 2);
      await writeFile(capabilityPackJournalWitnessPath(file), zeroHeightWitness(), "utf8");
      if (arrangement === "anchor deleted") {
        await rm(capabilityPackJournalAnchorPath(file));
      }

      const verification = await journal.verify();
      expect(verification.attested, arrangement).toBe(false);
      expect(verification.issues[0]!.message, arrangement).toContain("committing to 0 entries");
    }
  });

  it("the same constant planted OFF-SITE is a plant too — the rule is the record, not the location", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-pack-journal-offsite-plant-"));
    const file = await newJournalPath();
    const journal = new FileCapabilityPackMutationJournal(file, undefined, dir);
    await journal.append({ kind: "install_recorded", installId: "i", packId: "p", payload: {} });
    await journal.append({ kind: "apply_completed", installId: "i", packId: "p", payload: {} });
    const entries = await readLines(file);
    await writeFile(
      auditChainOffsiteWitnessPath(dir, await resolveLedgerPathForOffsiteWitness(file), entries[0]!.hash),
      zeroHeightWitness(),
      "utf8"
    );

    const verification = await journal.verify();
    expect(verification.attested).toBe(false);
    expect(verification.issues[0]!.message).toContain("committing to 0 entries");
  });

  it("the WRITER refuses to advance past a planted zero-height record either", async () => {
    const file = await newJournalPath();
    const journal = await seed(file, 2);
    await writeFile(capabilityPackJournalWitnessPath(file), zeroHeightWitness(), "utf8");
    const anchorBefore = await readFile(capabilityPackJournalAnchorPath(file), "utf8");

    await commitCapabilityPackJournalHeight(file, await readLines(file));

    expect(await readFile(capabilityPackJournalAnchorPath(file), "utf8")).toBe(anchorBefore);
    expect(JSON.parse(await readFile(capabilityPackJournalWitnessPath(file), "utf8")).highWaterLength).toBe(0);
  });
});

/**
 * ROUND 7, THE TWIN OF `witnessed`, FOUND IN ROUND 7'S OWN NEW FIELD. `corroborated` first meant
 * PRESENT while `witnessed` two lines above it meant CURRENT — and the off-site record is written LAST
 * of the three, so a crash after the anchor leaves one behind it. A record that lags protects only up
 * to its own mark, so reporting it as corroboration claims cover for a rollback it cannot refuse.
 */
describe("capability-pack journal — the off-site record must be CURRENT, not merely present", () => {
  it("a LAGGING off-site record is reported as not current, advanced on read, and never created on read", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-pack-journal-lag-"));
    const file = await newJournalPath();
    const journal = new FileCapabilityPackMutationJournal(file, undefined, dir);
    for (const kind of ["install_recorded", "apply_completed", "verify_completed"] as const) {
      await journal.append({ kind, installId: "i", packId: "p", payload: {} });
    }
    const entries = await readLines(file);
    const recordPath = auditChainOffsiteWitnessPath(
      dir,
      await resolveLedgerPathForOffsiteWitness(file),
      entries[0]!.hash
    );
    // Exactly the crash window: the anchor is at 3, the off-site record only reached 2.
    await writeFile(
      recordPath,
      `${JSON.stringify(makeAuditChainAnchorWitness({ highWaterLength: 2, highWaterEntryId: entries[1]!.id }), null, 2)}\n`,
      "utf8"
    );

    // The first read ADVANCES it — that claims no more than the authenticated anchor already proves.
    expect((await journal.verify()).height).toMatchObject({ kind: "anchored", corroborated: true });
    expect(JSON.parse(await readFile(recordPath, "utf8")).highWaterLength).toBe(3);

    // ...and with the record GONE, the same read creates nothing and reports the gap instead.
    await rm(recordPath);
    expect((await journal.verify()).height).toMatchObject({ kind: "anchored", corroborated: false });
    await expect(readFile(recordPath, "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("a lagging record that cannot be advanced is NOT reported as corroboration", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-pack-journal-lag-ro-"));
    const file = await newJournalPath();
    const journal = new FileCapabilityPackMutationJournal(file, undefined, dir);
    for (const kind of ["install_recorded", "apply_completed", "verify_completed"] as const) {
      await journal.append({ kind, installId: "i", packId: "p", payload: {} });
    }
    const entries = await readLines(file);
    const recordPath = auditChainOffsiteWitnessPath(dir, await resolveLedgerPathForOffsiteWitness(file), entries[0]!.hash);
    await writeFile(
      recordPath,
      `${JSON.stringify(makeAuditChainAnchorWitness({ highWaterLength: 2, highWaterEntryId: entries[1]!.id }), null, 2)}\n`,
      "utf8"
    );
    // The state a read-only home leaves: the advance cannot land, so the claim must not be made.
    const state = capabilityPackJournalHeightState(
      entries,
      await readCapabilityPackJournalAnchorForTest(file),
      await readCapabilityPackJournalWitnessForTest(file),
      await readAuditChainOffsiteWitness(dir, file, entries[0]!.hash)
    );
    expect(state).toMatchObject({ kind: "anchored", committedHeight: 3, corroborated: false });
  });
});
