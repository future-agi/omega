import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runVerifiedTaskTree } from "./verified-task-tree.js";
import { FileVerifiedTreeMemory, InMemoryVerifiedTreeMemory, goalKeyOf, inputHashOf, type VerifiedResultRecord } from "./verified-tree-memory.js";
import type { JsonValue } from "./types.js";

// With held secret values, FileVerifiedTreeMemory masks
// ONLY each record's content fields (a verified result's output and evidence, a decomposition's subgoals) as it reads,
// saves, recalls and snapshots, legacy records included. Identities, hashes and receipts are never changed. A record whose
// content masking changed is marked `sanitized`, and the verified task tree never replays a sanitized record as verified.
// Checks are booleans with fixed messages. Values are synthetic.

const HELD = "verifiedTreeHeldProbe0123456789";
type Options = { readonly redactValues?: readonly string[] };
/** Built through a loose constructor type, so this file runs where the options parameter does not exist yet (red). */
const Redacting = FileVerifiedTreeMemory as unknown as new (filePath: string, now?: () => string, options?: Options) => FileVerifiedTreeMemory;
type Sanitizable = VerifiedResultRecord & { readonly sanitized?: true };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function file(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-vtm-mask-"));
  dirs.push(dir);
  return join(dir, "verified-tree.json");
}

describe("FileVerifiedTreeMemory redactValues", () => {
  it("a save masks output and evidence only, marks the record sanitized, and keeps every identity and receipt", async () => {
    const f = file();
    new Redacting(f, () => "2026-11-03T00:00:00Z", { redactValues: [HELD, "0000abcd"] }).saveVerified({
      goalKey: "0000abcd", inputHash: "0000beef", output: { answer: `uses ${HELD}`, [HELD]: 7, ok: true }, certificateKind: "execute", evidence: `run ${HELD}`
    });
    const bytes = readFileSync(f, "utf8");
    expect(bytes.includes(HELD), "the file holds the held value").toBe(false);
    const record = JSON.parse(bytes).verified[0] as Sanitizable & { output: Record<string, JsonValue> };
    expect(record.goalKey === "0000abcd" && record.inputHash === "0000beef", "identities are never masked, even when a held value equals one").toBe(true);
    expect(record.certificateKind === "execute" && record.verifiedAt === "2026-11-03T00:00:00Z" && record.hits === 0, "receipts are unchanged").toBe(true);
    expect(record.output.answer === "uses [redacted]" && record.output["[redacted]"] === 7 && record.output.ok === true, "typed output keeps its types; names and strings are masked").toBe(true);
    expect(record.evidence === "run [redacted]" && record.sanitized === true, "evidence masked and the record marked sanitized").toBe(true);
  });

  it("a record with no held value is stored as given and is not marked", async () => {
    const f = file();
    new Redacting(f, undefined, { redactValues: [HELD] }).saveVerified({ goalKey: "g", inputHash: "i", output: "plain", certificateKind: "execute", evidence: "society-chat" });
    const record = JSON.parse(readFileSync(f, "utf8")).verified[0] as Sanitizable;
    expect(record.output === "plain" && record.evidence === "society-chat" && record.sanitized === undefined, "unchanged and unmarked").toBe(true);
  });

  it("a legacy record is read, snapshotted, recalled and rewritten as its masked projection", async () => {
    const f = file();
    writeFileSync(f, JSON.stringify({ verified: [{ goalKey: "old", inputHash: "in", output: `legacy ${HELD}`, certificateKind: "execute", evidence: `legacy ${HELD}`, hits: 2 }], decompositions: [] }));
    const memory = new Redacting(f, undefined, { redactValues: [HELD] });
    const snap = memory.snapshot().verified[0] as Sanitizable;
    expect(snap.output === "legacy [redacted]" && snap.sanitized === true && snap.hits === 2, "the snapshot is the masked projection").toBe(true);
    const recalled = memory.recallVerified("old", "in") as Sanitizable | undefined;
    expect(recalled?.output === "legacy [redacted]" && recalled.sanitized === true && recalled.hits === 3, "the recall returns the projection and counts the hit").toBe(true);
    expect(readFileSync(f, "utf8").includes(HELD), "the recall's rewrite holds the held value").toBe(false);
  });

  it("subgoals are masked and marked; a repeated masked split still counts, and a held value inside the placeholder never grows it", async () => {
    const f = file();
    const memory = new Redacting(f, undefined, { redactValues: [HELD, "redacted"] });
    for (let round = 0; round < 3; round += 1) memory.saveDecomposition("goal", [`use ${HELD}`, "revoke redacted"]);
    const record = JSON.parse(readFileSync(f, "utf8")).decompositions[0] as { subgoals: string[]; successCount: number; sanitized?: true };
    expect(JSON.stringify(record.subgoals) === JSON.stringify(["use [redacted]", "revoke [redacted]"]), "each subgoal masked once").toBe(true);
    expect(record.successCount === 3 && record.sanitized === true, "the same split counted three times, marked").toBe(true);
  });

  it("the document helper masks a whole tree the same way (the fleet's own writer)", async () => {
    const module = (await import("./verified-tree-memory.js")) as { readonly redactVerifiedTreeDocument?: (document: object, values: readonly string[]) => { verified: Sanitizable[]; decompositions: { subgoals: string[]; sanitized?: true }[] } };
    expect(typeof module.redactVerifiedTreeDocument, "core exports redactVerifiedTreeDocument").toBe("function");
    const out = module.redactVerifiedTreeDocument!({
      verified: [{ goalKey: "g", inputHash: "i", output: HELD, certificateKind: "execute", evidence: "e" }],
      decompositions: [{ goalKey: "g", subgoals: [HELD], successCount: 1 }]
    }, [HELD]);
    expect(JSON.stringify(out).includes(HELD), "the document holds the held value").toBe(false);
    expect(out.verified[0]!.goalKey === "g" && out.verified[0]!.sanitized === true && out.decompositions[0]!.sanitized === true, "identities kept, records marked").toBe(true);
  });

  it("control: without options the file is written as before", () => {
    const f = file();
    new FileVerifiedTreeMemory(f).saveVerified({ goalKey: "g", inputHash: "i", output: "plain", certificateKind: "execute", evidence: "society" });
    const record = JSON.parse(readFileSync(f, "utf8")).verified[0] as Sanitizable;
    expect(record.output === "plain" && record.evidence === "society" && record.sanitized === undefined, "unchanged").toBe(true);
  });
});

describe("the verified task tree never replays a sanitized record as verified", () => {
  async function run(sanitized: boolean): Promise<{ solves: number; recalled: boolean; verified: boolean }> {
    const memory = new InMemoryVerifiedTreeMemory();
    memory.saveVerified({ goalKey: goalKeyOf("Total the basket"), inputHash: inputHashOf(undefined), output: 5, certificateKind: "execute", evidence: "cached", ...(sanitized ? { sanitized: true as const } : {}) } as VerifiedResultRecord);
    let solves = 0;
    const result = await runVerifiedTaskTree("Total the basket", {
      memory,
      solve: async () => { solves += 1; return { output: 5 }; },
      certify: async (node) => ({ verdict: node.output === 5 ? "pass" : "fail", evidence: "recomputed 5", certificateKind: "execute" }),
      decompose: async () => ({ subgoals: [] })
    });
    return { solves, recalled: result.root.recalled === true, verified: result.verified };
  }

  it("a sanitized record is a miss: the node is solved and verified again", async () => {
    const outcome = await run(true);
    expect(outcome.solves === 1 && !outcome.recalled && outcome.verified, "solved fresh, not recalled").toBe(true);
  });

  it("control: an unsanitized record is recalled as before", async () => {
    const outcome = await run(false);
    expect(outcome.solves === 0 && outcome.recalled && outcome.verified, "recalled, not solved").toBe(true);
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { existsSync } from "node:fs";
import { redactVerifiedRecord, redactVerifiedTreeDocument } from "./verified-tree-memory.js";

const FLEET_CONTENT = ["output", "evidence", "code", "answer", "patch"] as const;
type FleetRecord = VerifiedResultRecord & { code?: string; answer?: string; patch?: string; taskId?: string; benchmark?: string; artifactKind?: string; result?: { ok: boolean; receipt: string }; lineage?: string };

function fleetRecord(alias: "code" | "answer" | "patch", key: string): FleetRecord {
  return { goalKey: key, inputHash: "inputs", output: `payload ${HELD}`, [alias]: `payload ${HELD}`, evidence: `run ${HELD}`, certificateKind: "execute", taskId: "task", benchmark: "bench", artifactKind: alias, result: { ok: true, receipt: "executed" }, lineage: "lineage" };
}

describe("r4 field-scoped extended records", () => {
  it("file-backed saves, retained legacy records, snapshots and recall mask all fleet content aliases", () => {
    const f = file();
    const legacy = fleetRecord("patch", "legacy");
    writeFileSync(f, JSON.stringify({ verified: [legacy], decompositions: [] }));
    const memory = new FileVerifiedTreeMemory(f, undefined, { redactValues: [HELD], contentFields: FLEET_CONTENT });
    for (const alias of ["code", "answer", "patch"] as const) memory.saveVerified(fleetRecord(alias, alias));
    const bytes = readFileSync(f, "utf8");
    expect(!bytes.includes(HELD), "all persisted content copies are masked").toBe(true);
    expect(memory.snapshot().verified.length === 4, "retained and incoming records survive").toBe(true);
    for (const record of memory.snapshot().verified) {
      expect(record.sanitized === true && !JSON.stringify(record).includes(HELD), "snapshot projects every alias").toBe(true);
      expect(memory.recallVerified(record.goalKey, record.inputHash)?.sanitized === true, "recall retains sanitized status").toBe(true);
    }
  });

  it("document projection preserves all receipts even when their values equal held content", () => {
    const f = file();
    const record: FleetRecord = { ...fleetRecord("code", HELD), inputHash: HELD, taskId: HELD, benchmark: HELD, artifactKind: HELD, result: { ok: true, receipt: HELD }, lineage: HELD, verifiedAt: HELD, hits: 9 };
    writeFileSync(f, JSON.stringify(redactVerifiedTreeDocument({ verified: [record] }, [HELD], FLEET_CONTENT)));
    const stored = JSON.parse(readFileSync(f, "utf8")).verified[0] as FleetRecord;
    expect(stored.output === "payload [redacted]" && stored.code === "payload [redacted]" && stored.sanitized === true, "content copies are projected").toBe(true);
    expect(stored.goalKey === HELD && stored.inputHash === HELD && stored.taskId === HELD && stored.benchmark === HELD && stored.artifactKind === HELD && stored.result?.receipt === HELD && stored.lineage === HELD && stored.verifiedAt === HELD && stored.hits === 9, "identity and receipt fields are not content").toBe(true);
    let refused = false;
    try { redactVerifiedRecord(record, [HELD], ["goalKey"]); } catch { refused = true; }
    expect(refused, "receipt fields cannot be opted into the content schema").toBe(true);
  });

  it("a PEM body in one content field covers sibling strings and member names, never receipts", () => {
    const f = file();
    const body = "BodyProbeAbCdEf0123456789XYZ";
    const excerpt = body.slice(4, 20);
    const record: FleetRecord = { ...fleetRecord("answer", "pem"), output: { block: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`, [excerpt]: excerpt }, answer: excerpt, evidence: excerpt, lineage: excerpt };
    new FileVerifiedTreeMemory(f, undefined, { redactValues: [], contentFields: FLEET_CONTENT }).saveVerified(record);
    const stored = JSON.parse(readFileSync(f, "utf8")).verified[0] as FleetRecord;
    expect(!JSON.stringify([stored.output, stored.answer, stored.evidence]).includes(excerpt), "sibling excerpts and member names are swept").toBe(true);
    expect(stored.lineage === excerpt && stored.sanitized === true, "the sweep never touches lineage").toBe(true);
  });

  it("a suffix-completed held value is absent from a persisted collision name and repeated masking stays equal", () => {
    const f = file();
    const other = "OtherCollisionProbe0123456789";
    const suffixHeld = "suffixAb#2";
    const values = [HELD, other, suffixHeld];
    const memory = new FileVerifiedTreeMemory(f, undefined, { redactValues: values });
    memory.saveVerified({ goalKey: "collision", inputHash: "inputs", output: { [`k-${HELD}-suffixAb`]: 1, [`k-${other}-suffixAb`]: 2 }, certificateKind: "execute", evidence: "executed" });
    const once = readFileSync(f, "utf8");
    expect(values.every((value) => !once.includes(value)), "no collision candidate completes a held value").toBe(true);
    const record = memory.snapshot().verified[0]!;
    expect(Object.keys(record.output as object).length === 2, "both members remain").toBe(true);
    memory.saveVerified(record);
    expect(readFileSync(f, "utf8") === once, "a repeat save has stable names and text").toBe(true);
  });

  it("post-import Symbol.split and Symbol.replace pollution cannot persist held values", () => {
    const f = file();
    const split = Object.getOwnPropertyDescriptor(String.prototype, Symbol.split);
    const replace = Object.getOwnPropertyDescriptor(String.prototype, Symbol.replace);
    let refused = false;
    let written = "";
    try {
      Object.defineProperty(String.prototype, Symbol.split, { configurable: true, value: (text: string) => [text] });
      Object.defineProperty(String.prototype, Symbol.replace, { configurable: true, value: (text: string) => text });
      try {
        new FileVerifiedTreeMemory(f, undefined, { redactValues: [HELD] }).saveVerified({ goalKey: "pollution", inputHash: "inputs", output: HELD, certificateKind: "execute", evidence: "executed" });
        written = readFileSync(f, "utf8");
      } catch { refused = true; }
    } finally {
      if (split === undefined) Reflect.deleteProperty(String.prototype, Symbol.split); else Object.defineProperty(String.prototype, Symbol.split, split);
      if (replace === undefined) Reflect.deleteProperty(String.prototype, Symbol.replace); else Object.defineProperty(String.prototype, Symbol.replace, replace);
    }
    expect(refused ? !existsSync(f) : written.length > 0 && !written.includes(HELD), "polluted intrinsics cannot write held values").toBe(true);
  });

  it("a non-settling body/marker overlap refuses without replacing an existing file", () => {
    const f = file();
    const before = JSON.stringify({ verified: [], decompositions: [] });
    writeFileSync(f, before);
    let refused = false;
    try {
      new FileVerifiedTreeMemory(f, undefined, { redactValues: [] }).saveDecomposition("refused", ["-----BEGIN PRIVATE KEY-----\n[redacted]\n-----END PRIVATE KEY-----", "[redacted]"]);
    } catch { refused = true; }
    expect(refused && readFileSync(f, "utf8") === before, "an unsafe replacement marker leaves the file unchanged").toBe(true);
  });
});


it("collision allocation refuses without writing when every numbered candidate contains a held value", () => {
  const f = file();
  const other = "OtherNoSafeNameProbe012345";
  let refused = false;
  try {
    new FileVerifiedTreeMemory(f, undefined, { redactValues: [HELD, other, "redacted"] }).saveVerified({ goalKey: "collision-refusal", inputHash: "inputs", output: { [HELD]: 1, [other]: 2 }, certificateKind: "execute", evidence: "executed" });
  } catch { refused = true; }
  expect(refused && !existsSync(f), "no safe member name means no file is written").toBe(true);
});


it("post-import selective Array toJSON cannot discard a masked content tuple", () => {
  const f = file();
  const memory = new FileVerifiedTreeMemory(f, undefined, { redactValues: [HELD] });
  const original: VerifiedResultRecord = { goalKey: "tojson", inputHash: "inputs", output: HELD, certificateKind: "execute", evidence: "executed" };
  const before = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
  let projected = false;
  let cleanUnchanged = false;
  let written = "";
  let failed = false;
  try {
    Object.defineProperty(Array.prototype, "toJSON", {
      configurable: true,
      value: function (this: unknown[]) { return this.length === 2 ? "constant tuple" : this; },
    });
    const masked = redactVerifiedRecord(original, [HELD]);
    projected = masked.output === "[redacted]" && masked.sanitized === true && original.output === HELD;
    const clean = { ...original, output: "ordinary" };
    cleanUnchanged = redactVerifiedRecord(clean, [HELD]) === clean;
    memory.saveVerified(original);
    written = readFileSync(f, "utf8");
  } catch { failed = true; }
  finally {
    if (before === undefined) Reflect.deleteProperty(Array.prototype, "toJSON");
    else Object.defineProperty(Array.prototype, "toJSON", before);
  }
  expect(!failed && projected && cleanUnchanged, "serialization hooks cannot choose whether a content projection changed").toBe(true);
  expect(written.length > 0 && !written.includes(HELD), "the selective tuple hook cannot persist the raw held value").toBe(true);
  const stored = memory.snapshot().verified[0];
  expect(stored?.sanitized === true && stored.output === "[redacted]", "the persisted projection remains marked and readable after restoring the prototype").toBe(true);
});

for (const legacy of [false, true]) {
  it(`missing-END PEM remains readable through ${legacy ? "legacy" : "new"} file snapshots, recalls and repeat saves`, () => {
    const f = file();
    const body = "MissingEndBodyAbCdEf0123456789XYZ";
    const excerpt = body.slice(4, 20);
    const block = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE`;
    const record: VerifiedResultRecord = { goalKey: "incomplete", inputHash: "inputs", output: block, evidence: excerpt, certificateKind: "execute", verifiedAt: "2026-01-01T00:00:00Z", hits: 2 };
    const subgoals = [block, excerpt];
    if (legacy) writeFileSync(f, JSON.stringify({ verified: [record], decompositions: [{ goalKey: "split", subgoals, successCount: 1 }] }));
    const memory = new FileVerifiedTreeMemory(f, undefined, { redactValues: [] });
    if (!legacy) {
      memory.saveVerified(record);
      memory.saveDecomposition("split", subgoals);
    }
    const snapshot = memory.snapshot();
    expect(snapshot.verified[0]?.sanitized === true && snapshot.decompositions[0]?.sanitized === true, "new and retained incomplete blocks project as sanitized records").toBe(true);
    expect(!JSON.stringify(snapshot).includes(excerpt) && !JSON.stringify(snapshot).includes("-----BEGIN"), "neither sibling excerpts nor opening delimiters survive the snapshot").toBe(true);
    const recalled = memory.recallVerified("incomplete", "inputs");
    expect(recalled?.sanitized === true && recalled.output === "[redacted]" && recalled.verifiedAt === record.verifiedAt, "incomplete blocks can be recalled without changing receipts").toBe(true);
    const once = readFileSync(f, "utf8");
    memory.saveVerified(record);
    expect(readFileSync(f, "utf8") === once, "a repeat save keeps the masked tree byte-stable").toBe(true);
    memory.saveDecomposition("split", subgoals);
    memory.saveDecomposition("split", subgoals);
    const reopened = new FileVerifiedTreeMemory(f, undefined, { redactValues: [] });
    expect(reopened.snapshot().decompositions[0]?.successCount === 3, "identical incomplete splits still count each success").toBe(true);
    expect(reopened.recallVerified("incomplete", "inputs")?.sanitized === true, "a fresh store instance can recall the persisted incomplete projection").toBe(true);
    expect(!readFileSync(f, "utf8").includes(excerpt), "all repeated writes retain the masked sibling projection").toBe(true);
  });
}
