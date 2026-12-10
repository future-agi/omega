/**
 * S7 (round 0d): the collective ledger deduplicates a lesson WITHIN ONE TENANT, never across one.
 *
 * `contribute` deduplicates by a content-addressed id and returns the lesson it already holds. The id hashed the
 * claim and the scope tags only, while retrieval is fenced by `provenance.tenantId`. So a tenant contributing a
 * claim another tenant had already contributed got that tenant's lesson back (its agent, its source experience,
 * its tenant id), `created: false`, and no lesson of its own: its own fenced retrieval then found nothing. The id
 * now includes the tenant a lesson names, so each tenant gets its own lesson and a re-contribution in the same
 * tenant is still idempotent. A lesson that names no tenant keeps the id it always had.
 *
 * Citations are the same lookup the other way round: `contribute` kept any cited id the WHOLE ledger held and copied
 * that lesson's citation depth. Lesson ids are content-addressed and `lessonContentId` is exported, so a tenant could
 * cite the id of a guessed claim under another tenant and read, from its own lesson's citations and depth, whether
 * that tenant holds the lesson. A contribution naming a tenant now keeps only citations `learnFromShared` would let
 * that tenant retrieve; the rest are dropped like ids the ledger never held.
 */
import { describe, expect, it } from "vitest";
import {
  createCollectiveKnowledgeLedger,
  lessonContentId,
  type CollectiveEvidenceGate,
  type CollectiveLesson,
  type CollectiveLessonInput
} from "./collective-knowledge.js";

const ALWAYS_ENDORSE: CollectiveEvidenceGate = () => ({ endorse: true, reason: "test-endorse" });
const CLAIM = "Refund a gift card bought abroad only after the issuer confirms";
const QUERY = "refund gift card abroad issuer";

function lessonFrom(tenantId: string | undefined, agentId: string, sourceExperience: string, claim = CLAIM): CollectiveLessonInput {
  return {
    kind: "insight",
    claim,
    provenance: {
      agentId,
      sourceExperience,
      at: "2026-10-21T09:00:00.000Z",
      ...(tenantId !== undefined ? { tenantId } : {}),
      metadata: { case: `${agentId}-case-4471` }
    }
  };
}

/** `mine` carries nothing of `theirs`: not its id, nor any provenance value `mine` did not supply itself. */
function expectNothingOf(mine: CollectiveLesson, theirs: CollectiveLesson): void {
  expect(mine.lessonId).not.toBe(theirs.lessonId);
  const text = JSON.stringify(mine);
  expect(text).not.toContain(theirs.lessonId);
  for (const value of [theirs.provenance.agentId, theirs.provenance.sourceExperience, theirs.provenance.tenantId]) {
    if (value !== undefined) expect(text).not.toContain(JSON.stringify(value));
  }
  expect(text).not.toContain(JSON.stringify(theirs.provenance.metadata));
}

describe("a lesson another tenant already contributed is never handed back", () => {
  it("B contributes A's claim and gets a lesson of its own, with nothing of A's in it", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const a = ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run-17"));
    const aAsWritten = JSON.stringify(a.lesson);

    const b = ledger.contribute(lessonFrom("globex", "globex-agent", "globex-run-3"));

    expect(b.created).toBe(true);
    expect(b.lesson.provenance).toMatchObject({ agentId: "globex-agent", sourceExperience: "globex-run-3", tenantId: "globex" });
    expectNothingOf(b.lesson, a.lesson);
    expect(JSON.stringify(ledger.get(a.lesson.lessonId))).toBe(aAsWritten);
    expect(ledger.list()).toHaveLength(2);
    const recalled = (tenantId: string) => ledger.learnFromShared(QUERY, { tenantId }).map((hit) => hit.lesson.lessonId);
    expect(recalled("globex")).toEqual([b.lesson.lessonId]);
    expect(recalled("acme")).toEqual([a.lesson.lessonId]);
  });

  it("interleaved contributions from two tenants make one lesson each, and each call gets its own tenant's", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const order = ["acme", "globex", "globex", "acme", "acme", "globex"];
    const results = order.map((tenantId) => ledger.contribute(lessonFrom(tenantId, `${tenantId}-agent`, `${tenantId}-run`)));

    for (const [index, result] of results.entries()) expect(result.lesson.provenance.tenantId).toBe(order[index]);
    expect(results.map((result) => result.created)).toEqual([true, true, false, false, false, false]);
    expect(ledger.list()).toHaveLength(2);
  });

  it("a tenant-bound lesson and a lesson that names no tenant are two lessons", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const shared = ledger.contribute(lessonFrom(undefined, "ops-agent", "ops-run"));
    const acme = ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run"));

    expect(acme.created).toBe(true);
    expectNothingOf(acme.lesson, shared.lesson);
    expect(ledger.learnFromShared(QUERY, { tenantId: "acme" }).map((hit) => hit.lesson.lessonId)).toEqual([acme.lesson.lessonId]);
  });

  it.each([
    ["upper case", "acme", "ACME"],
    ["title case", "acme", "Acme"],
    ["a zero-width space", "acme", "acme​"],
    ["NFD against NFC", "café", "café"],
    ["a Cyrillic look-alike letter", "acme", "аcme"]
  ])("a tenant id in %s is another tenant, as the retrieval fence compares it", (_name, original, variant) => {
    expect(variant).not.toBe(original);
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const a = ledger.contribute(lessonFrom(original, "agent-1", "run-1"));
    const b = ledger.contribute(lessonFrom(variant, "agent-2", "run-2"));

    expect(b.created).toBe(true);
    expect(b.lesson.provenance.tenantId).toBe(variant);
    expect(b.lesson.lessonId).not.toBe(a.lesson.lessonId);
    expect(ledger.learnFromShared(QUERY, { tenantId: variant }).map((hit) => hit.lesson.lessonId)).toEqual([b.lesson.lessonId]);
  });
});

describe("positive twins: the same lesson in the same tenant is still one lesson", () => {
  it("the same claim twice in one tenant (another agent, case and spacing changed) is the first lesson", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const first = ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run-17"));
    const again = ledger.contribute(lessonFrom("acme", "acme-agent-2", "acme-run-18", `  ${CLAIM.toUpperCase()}  `));

    expect(again.created).toBe(false);
    expect(again.lesson).toBe(first.lesson);
    expect(ledger.list()).toHaveLength(1);
  });

  it("a tenant id with surrounding spaces is the same tenant: the ledger stores it trimmed and fences on that", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const first = ledger.contribute(lessonFrom(" acme ", "acme-agent", "acme-run-17"));
    expect(first.lesson.provenance.tenantId).toBe("acme");
    expect(ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run-18")).created).toBe(false);
    expect(lessonContentId(CLAIM, [], " acme ")).toBe(lessonContentId(CLAIM, [], "acme"));
  });

  it("a blank tenant id is no tenant: the same lesson as one that names none", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const first = ledger.contribute(lessonFrom(undefined, "ops-agent", "ops-run"));
    expect(ledger.contribute(lessonFrom("   ", "ops-agent", "ops-run-2")).lesson).toBe(first.lesson);
  });

  it("a lesson that names no tenant keeps the id it had before tenants were part of the id", () => {
    // Computed with lessonContentId at 2afe4a0cc, which hashed the claim and the scope only.
    expect(lessonContentId(CLAIM, [])).toBe("lesson-73276cc2033e595c6a99f04e");
    expect(lessonContentId("Retry the export with a smaller page size", ["exports", "Billing"])).toBe("lesson-50671d47bc9310753338aefa");
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    expect(ledger.contribute(lessonFrom(undefined, "ops-agent", "ops-run")).lesson.lessonId).toBe("lesson-73276cc2033e595c6a99f04e");
  });
});

describe("a citation never shows a tenant whether another tenant holds a lesson", () => {
  const SECRET_CLAIM = "acme is moving its billing to the Lisbon datacenter in November";
  const BILLING = ["billing"];

  function contributeCiting(
    ledger: ReturnType<typeof createCollectiveKnowledgeLedger>,
    tenantId: string | undefined,
    citations: readonly string[]
  ) {
    return ledger.contribute({ ...lessonFrom(tenantId, "probe-agent", "probe-run", "a probe note about billing"), scope: BILLING, citations });
  }

  it("B cites the id of A's lesson (computed from a guessed claim): dropped, exactly as an id no tenant holds", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const a = ledger.contribute({ ...lessonFrom("acme", "acme-agent", "acme-run", SECRET_CLAIM), scope: BILLING });
    const guess = lessonContentId(SECRET_CLAIM.toUpperCase(), BILLING, "acme");
    expect(guess).toBe(a.lesson.lessonId);

    const probe = contributeCiting(ledger, "globex", [guess]);

    expect(probe.lesson.citations).toEqual([]);
    expect(probe.lesson.citationDepth).toBe(0);
    expect(JSON.stringify(probe.lesson)).not.toContain(a.lesson.lessonId);
    expect(ledger.citationGraph().edges).toEqual([]);
    // The same probe against a ledger where acme holds nothing: B cannot tell the two apart.
    const empty = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    expect(contributeCiting(empty, "globex", [guess]).lesson).toEqual(probe.lesson);
  });

  it("A's citation depth does not leak either: B citing A's deep lesson stays at depth 0", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const root = ledger.contribute({ ...lessonFrom("acme", "acme-agent", "acme-run-1", SECRET_CLAIM), scope: BILLING });
    const deep = ledger.contribute({ ...lessonFrom("acme", "acme-agent", "acme-run-2", "Lisbon cutover needs a billing freeze"), scope: BILLING, citations: [root.lesson.lessonId] });
    expect(deep.lesson.citationDepth).toBe(1);

    const probe = contributeCiting(ledger, "globex", [deep.lesson.lessonId, root.lesson.lessonId]);
    expect(probe.lesson.citations).toEqual([]);
    expect(probe.lesson.citationDepth).toBe(0);
  });

  it.each([
    ["another tenant's lesson", "acme", "globex"],
    ["a lesson that names no tenant, which a tenant's fenced retrieval never returns", undefined, "globex"],
    ["a tenant id in another case", "acme", "ACME"],
    ["a tenant id with a zero-width space", "acme", "acme\u200b"]
  ])("a contribution naming a tenant drops a citation of %s", (_name, citedTenant, citingTenant) => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const cited = ledger.contribute({ ...lessonFrom(citedTenant, "agent-1", "run-1", SECRET_CLAIM), scope: BILLING });
    expect(ledger.learnFromShared("Lisbon billing datacenter", { tenantId: citingTenant })).toEqual([]);

    expect(contributeCiting(ledger, citingTenant, [cited.lesson.lessonId]).lesson.citations).toEqual([]);
  });

  it("positive twins: a tenant cites its own lessons, and a contribution naming no tenant cites any lesson", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const acmeRoot = ledger.contribute({ ...lessonFrom("acme", "acme-agent", "acme-run", SECRET_CLAIM), scope: BILLING });
    const shared = ledger.contribute({ ...lessonFrom(undefined, "ops-agent", "ops-run", "Freeze billing before any datacenter move"), scope: BILLING });

    const own = contributeCiting(ledger, "acme", [acmeRoot.lesson.lessonId, "lesson-not-in-the-ledger"]);
    expect(own.lesson.citations).toEqual([acmeRoot.lesson.lessonId]);
    expect(own.lesson.citationDepth).toBe(1);
    // Trimmed, as the ledger stores and fences a tenant id.
    const padded = ledger.contribute({ ...lessonFrom(" acme ", "acme-agent", "acme-run-2", "Lisbon cutover runbook"), scope: BILLING, citations: [own.lesson.lessonId] });
    expect(padded.lesson.citations).toEqual([own.lesson.lessonId]);
    expect(padded.lesson.citationDepth).toBe(2);
    // No tenant named: not fenced, as learnFromShared without tenantId is not.
    const unfenced = contributeCiting(ledger, undefined, [acmeRoot.lesson.lessonId, shared.lesson.lessonId]);
    expect(unfenced.lesson.citations).toEqual([acmeRoot.lesson.lessonId, shared.lesson.lessonId]);
    expect(unfenced.lesson.citationDepth).toBe(1);
  });
});

describe("the retrieval fence reads a tenant id as contribute stores it", () => {
  // S7 round 3 (security re-verification, MEDIUM 2): contribute, lessonContentId and the citation fence trim a tenant
  // id, as normalizeProvenance stores it, but learnFromShared compared the query's id untrimmed. A contributor naming
  // " acme" was handed acme's whole lesson (created: false) while the fence refused that same id the lesson.
  it.each([
    ["a leading space", " acme"],
    ["a trailing space", "acme "],
    ["a tab and a newline", "\tacme\n"]
  ])("a tenant id with %s: the dedupe hands it acme's lesson exactly when the fence lets it retrieve that lesson", (_name, padded) => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const acme = ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run-17"));

    const viaFence = ledger.learnFromShared(QUERY, { tenantId: padded }).map((hit) => hit.lesson.lessonId);
    const viaDedupe = ledger.contribute(lessonFrom(padded, "padded-agent", "padded-run"));

    expect(viaFence).toEqual([acme.lesson.lessonId]);
    expect(viaDedupe.created).toBe(false);
    expect(viaDedupe.lesson).toBe(acme.lesson);
    expect(ledger.list()).toHaveLength(1);
  });

  it.each([
    ["an empty id", ""],
    ["a blank id", "   "],
    ["a number", 7],
    ["null", null]
  ])("%s retrieves nothing: the fence stays closed, it does not open and it does not throw", (_name, tenantId) => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run"));
    ledger.contribute(lessonFrom(undefined, "ops-agent", "ops-run", `${CLAIM} for every region`));

    expect(ledger.learnFromShared(QUERY, { tenantId: tenantId as never })).toEqual([]);
  });

  it("positive twins: no tenantId is no fence, and each tenant still retrieves only its own lessons", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const acme = ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run"));
    const globex = ledger.contribute(lessonFrom("globex", "globex-agent", "globex-run"));
    const shared = ledger.contribute(lessonFrom(undefined, "ops-agent", "ops-run"));

    const ids = (tenantId?: string) => ledger.learnFromShared(QUERY, tenantId === undefined ? {} : { tenantId }).map((hit) => hit.lesson.lessonId);
    expect(ids().sort()).toEqual([acme.lesson.lessonId, globex.lesson.lessonId, shared.lesson.lessonId].sort());
    expect(ids("acme")).toEqual([acme.lesson.lessonId]);
    expect(ids("globex")).toEqual([globex.lesson.lessonId]);
    expect(ids("ACME")).toEqual([]);
  });
});

/**
 * PFL-R2-S7-N1: a `tenantId` that exists only on `Object.prototype` (assigned by a prototype-pollution bug elsewhere in
 * the process) is no tenant id. The ledger reads `tenantId` only as an own property of the provenance, the retrieval
 * options and a stored lesson's provenance, so the pollution neither picks the lesson a contribution dedupes against,
 * nor is stored as a lesson's tenant, nor opens, narrows or moves the retrieval and citation fences. The pollution is
 * set inside each test and always removed in `finally`; the assertions run after it is gone.
 */
function withPollutedTenantId<T>(tenantId: string, body: () => T): T {
  const proto = Object.prototype as Record<string, unknown>;
  expect(Object.hasOwn(Object.prototype, "tenantId")).toBe(false);
  try {
    proto.tenantId = tenantId;
    return body();
  } finally {
    delete proto.tenantId;
  }
}

describe("PFL-R2-S7-N1: a tenantId found only on a polluted Object.prototype changes nothing", () => {
  it("a contribution naming no tenant never gets acme's lesson, and its own lesson names no tenant", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const acme = ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run-17"));

    const mine = withPollutedTenantId("acme", () => ledger.contribute(lessonFrom(undefined, "ops-agent", "ops-run")));

    expect(mine.created).toBe(true);
    expectNothingOf(mine.lesson, acme.lesson);
    expect(Object.hasOwn(mine.lesson.provenance, "tenantId")).toBe(false);
    expect(mine.lesson.lessonId).toBe(lessonContentId(CLAIM, []));
    expect(ledger.contribute(lessonFrom(undefined, "ops-agent", "ops-run")).lesson).toBe(mine.lesson);
    expect(ledger.learnFromShared(QUERY, { tenantId: "acme" }).map((hit) => hit.lesson.lessonId)).toEqual([acme.lesson.lessonId]);
  });

  it("retrieval: options without their own tenantId stay unfenced, and acme's fence never takes a lesson that names no tenant", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const acme = ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run"));
    const globex = ledger.contribute(lessonFrom("globex", "globex-agent", "globex-run"));
    const shared = ledger.contribute(lessonFrom(undefined, "ops-agent", "ops-run"));

    const [unfenced, noOptions, acmeOnly] = withPollutedTenantId("acme", () => [
      ledger.learnFromShared(QUERY, {}).map((hit) => hit.lesson.lessonId),
      ledger.learnFromShared(QUERY).map((hit) => hit.lesson.lessonId),
      ledger.learnFromShared(QUERY, { tenantId: "acme" }).map((hit) => hit.lesson.lessonId)
    ]);

    const all = [acme.lesson.lessonId, globex.lesson.lessonId, shared.lesson.lessonId].sort();
    expect([...unfenced!].sort()).toEqual(all);
    expect([...noOptions!].sort()).toEqual(all);
    expect(acmeOnly).toEqual([acme.lesson.lessonId]);
  });

  it("citations: acme's contribution drops a lesson that names no tenant, and one naming no tenant may cite globex's, as without the pollution", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const shared = ledger.contribute(lessonFrom(undefined, "ops-agent", "ops-run", `${CLAIM} in every region`));
    const globex = ledger.contribute(lessonFrom("globex", "globex-agent", "globex-run", `${CLAIM} for globex`));

    const [acmeCites, openCites] = withPollutedTenantId("acme", () => [
      ledger.contribute({ ...lessonFrom("acme", "acme-agent", "acme-run", `${CLAIM} for acme`), citations: [shared.lesson.lessonId] }),
      ledger.contribute({ ...lessonFrom(undefined, "ops-agent", "ops-run-2", `${CLAIM} for ops`), citations: [globex.lesson.lessonId] })
    ]);

    expect(acmeCites!.lesson.citations).toEqual([]);
    expect(acmeCites!.lesson.citationDepth).toBe(0);
    expect(openCites!.lesson.citations).toEqual([globex.lesson.lessonId]);
    expect(openCites!.lesson.citationDepth).toBe(1);
  });

  it("positive twin: under the same pollution a contribution naming acme itself is acme's, deduped and fenced as acme's", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const first = ledger.contribute(lessonFrom("acme", "acme-agent", "acme-run"));
    const [again, fenced] = withPollutedTenantId("globex", () => [
      ledger.contribute(lessonFrom("acme", "acme-agent-2", "acme-run-2")),
      ledger.learnFromShared(QUERY, { tenantId: "acme" }).map((hit) => hit.lesson.lessonId)
    ]);
    expect((again as { created: boolean }).created).toBe(false);
    expect(fenced).toEqual([first.lesson.lessonId]);
  });
});
