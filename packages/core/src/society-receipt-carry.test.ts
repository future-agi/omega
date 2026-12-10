/**
 * society-receipt-carry.test.ts — GATE-CMP-022 round 7
 *
 * THE RESIDUAL, MEASURED: the answer guard's resume lane reads the restored transcript, and the
 * transcript is not append-only — `OmegaRuntime` clears and refills it on a context-manager
 * `compact` / `freshStart`, and the managed executor writes the next checkpoint from the rewritten
 * array. A delegation whose children all failed verification therefore survived in neither the
 * (empty, on resume) tool-result array nor the restored transcript, and the resumed run answered
 * "the team members confirmed" with no notice at all.
 *
 * These tests are written against the ways THIS fix is usually defeated:
 *  - by counting the same delegation TWICE once it lives in two places (the carry and the transcript);
 *  - by the ledger quietly DROPPING evidence when it hits its own bound;
 *  - by hoarding every dropped tool message until the checkpoint is the thing that breaks;
 *  - by trusting a ledger read back off disk, which is untrusted input like any other file.
 */

import { describe, expect, it } from "vitest";

import {
  classifyToolMessageReceiptEvidence,
  societyAnswerQualification,
} from "./society-answer-qualification.js";
import {
  OMEGA_SOCIETY_RECEIPT_CARRY_PROTOCOL,
  createSocietyReceiptCarryLedger,
  normalizeSocietyReceiptCarry,
  societyReceiptCarryToJson,
} from "./society-receipt-carry.js";
import { createSocietyCriterionReceipt } from "./society-criterion-receipt.js";
import type { JsonObject, Message } from "./types.js";

const MEASURED_REASON =
  "successful tool output did not directly establish every quoted exact-text claim";

function receipt(status: "verified" | "unverified", subtaskId = "subtask-1"): JsonObject {
  return createSocietyCriterionReceipt({
    status,
    societyId: "society-1",
    subtaskId,
    assignee: `member-${subtaskId}`,
    attempt: 1,
    successCriterion: `${subtaskId} audited`,
    artifact: `MEMBER-OUTPUT[${subtaskId}]`,
    evidence: [{ toolResultId: `t-${subtaskId}`, toolName: "file_read", resultSha256: "a".repeat(64) }],
    reason: status === "verified" ? "exact criterion established" : MEASURED_REASON,
  }) as unknown as JsonObject;
}

function delegationMessage(toolCallId: string, subtaskId = "subtask-1"): Message {
  return {
    role: "tool",
    name: "delegate_to_society",
    toolCallId,
    content: JSON.stringify({
      ok: false,
      executionSucceeded: false,
      criterionVerificationReceipts: [receipt("unverified", subtaskId)],
    }),
  };
}

function ordinaryMessage(toolCallId: string): Message {
  return { role: "tool", name: "sql_query", toolCallId, content: JSON.stringify({ rows: [1, 2, 3] }) };
}

describe("classifyToolMessageReceiptEvidence — the guard decides what is worth carrying", () => {
  it("a delegation result carries receipts; an ordinary tool result carries none", () => {
    expect(classifyToolMessageReceiptEvidence(delegationMessage("c1"))).toBe("receipts");
    expect(classifyToolMessageReceiptEvidence(ordinaryMessage("c2"))).toBe("none");
  });

  it("a delegation that declared failure with NO receipts still counts as receipt-bearing", () => {
    // The second encoding the guard reads. A harvest that only looked for `criterionVerificationReceipts`
    // would throw away the delegation-threw shape, and the run would resume looking clean.
    const threw: Message = {
      role: "tool",
      name: "delegate_to_society",
      toolCallId: "c3",
      content: JSON.stringify({ ok: false, executionSucceeded: false, message: "executor crashed" }),
    };
    expect(classifyToolMessageReceiptEvidence(threw)).toBe("receipts");
  });

  it("non-JSON and non-tool messages carry nothing", () => {
    expect(classifyToolMessageReceiptEvidence({ role: "tool", name: "cat", toolCallId: "c4", content: "plain text" })).toBe("none");
    expect(classifyToolMessageReceiptEvidence({ role: "assistant", content: JSON.stringify({ receiptId: "x", successCriterion: "y", status: "verified" }) })).toBe("none");
  });

  it("a message too large to parse is UNKNOWN, never assumed clean", () => {
    const huge: Message = { role: "tool", name: "sql_query", toolCallId: "c5", content: "x".repeat(4_000_001) };
    expect(classifyToolMessageReceiptEvidence(huge)).toBe("unknown");
  });
});

describe("the receipt carry-over ledger", () => {
  it("keeps the dropped delegation and ignores the dropped noise", () => {
    const outgoing: Message[] = [
      { role: "user", content: "audit release readiness" },
      delegationMessage("call_1"),
      ordinaryMessage("call_2"),
      { role: "assistant", content: "done" },
    ];
    const retained: Message[] = [{ role: "user", content: "[PROGRESS SUMMARY] the team was engaged" }];
    const ledger = createSocietyReceiptCarryLedger();
    ledger.harvest(outgoing, retained);

    const snapshot = ledger.snapshot();
    expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.messages[0]!.toolCallId).toBe("call_1");
    expect(snapshot.droppedReceiptBearing).toBe(false);
  });

  it("a RETAINED delegation is not harvested — by identity AND by call id", () => {
    // Compaction keeps the last N raw turns. If it keeps the delegation, harvesting it anyway would
    // put the same receipt in two lanes. The call-id test is the twin of the identity test: a rewrite
    // that CLONES the turns it keeps defeats identity alone.
    const message = delegationMessage("call_1");
    const clone = JSON.parse(JSON.stringify(message)) as Message;

    const byIdentity = createSocietyReceiptCarryLedger();
    byIdentity.harvest([message], [message]);
    expect(byIdentity.snapshot().messages).toHaveLength(0);

    const byCallId = createSocietyReceiptCarryLedger();
    byCallId.harvest([message], [clone]);
    expect(byCallId.snapshot().messages).toHaveLength(0);
  });

  it("two rewrites in one run do not carry the same delegation twice", () => {
    const message = delegationMessage("call_1");
    const ledger = createSocietyReceiptCarryLedger();
    ledger.harvest([message], []);
    ledger.harvest([message], []);

    expect(ledger.snapshot().messages).toHaveLength(1);
  });

  it("hitting the cap is LOUD: the ledger says it dropped receipt-bearing evidence", () => {
    // A bound that silently discarded a receipt would be a guard blind to a shape and silent about
    // its own blindness — the failure this program has already filed under its own name.
    const ledger = createSocietyReceiptCarryLedger();
    ledger.harvest(
      Array.from({ length: 70 }, (_, i) => delegationMessage(`call_${i}`, `subtask-${i}`)),
      []
    );
    const snapshot = ledger.snapshot();

    expect(snapshot.messages).toHaveLength(64);
    expect(snapshot.droppedReceiptBearing).toBe(true);
  });

  it("a dropped message too large to classify is COUNTED, not stored and not assumed clean", () => {
    const ledger = createSocietyReceiptCarryLedger();
    ledger.harvest([{ role: "tool", name: "sql_query", toolCallId: "c1", content: "x".repeat(4_000_001) }], []);
    const snapshot = ledger.snapshot();

    expect(snapshot.messages).toHaveLength(0);
    expect(snapshot.unclassifiedMessages).toBe(1);
  });

  it("record() takes a message the transcript will hold DIFFERENTLY, with no retention test", () => {
    // The admission-gate lane. `harvest` compares outgoing against retained and would see nothing
    // missing here: the message IS in the transcript — with its receipts replaced by a pointer.
    const ledger = createSocietyReceiptCarryLedger();
    ledger.record(delegationMessage("call_1"));
    ledger.record(ordinaryMessage("call_2"));

    expect(ledger.snapshot().messages).toHaveLength(1);
    expect(ledger.snapshot().messages[0]!.toolCallId).toBe("call_1");
  });

  it("a ledger read back off disk is normalized, never believed", () => {
    expect(normalizeSocietyReceiptCarry(undefined)).toBeUndefined();
    expect(normalizeSocietyReceiptCarry({ messages: [] })).toBeUndefined();
    expect(normalizeSocietyReceiptCarry({ protocol: "some-other/v9", messages: [] })).toBeUndefined();
    expect(normalizeSocietyReceiptCarry({ protocol: OMEGA_SOCIETY_RECEIPT_CARRY_PROTOCOL, messages: "not-an-array" })).toBeUndefined();

    // Entries that are not tool messages with string content are dropped, and dropping them is
    // RECORDED — a truncated file may not read back as a complete one.
    const partial = normalizeSocietyReceiptCarry({
      protocol: OMEGA_SOCIETY_RECEIPT_CARRY_PROTOCOL,
      messages: [delegationMessage("call_1"), { role: "assistant", content: "hi" }],
      droppedReceiptBearing: false,
      unclassifiedMessages: 0,
    });
    expect(partial?.messages).toHaveLength(1);
    expect(partial?.droppedReceiptBearing).toBe(true);
  });

  it("round-trips through JSON with its findings intact", () => {
    const ledger = createSocietyReceiptCarryLedger();
    ledger.harvest([delegationMessage("call_1")], []);
    const round = normalizeSocietyReceiptCarry(
      JSON.parse(JSON.stringify(societyReceiptCarryToJson(ledger.snapshot())))
    );

    expect(round?.messages).toHaveLength(1);
    expect(societyAnswerQualification([], [], round)?.unverifiedCriteria).toBe(1);
  });

  it("a prior ledger seeds the next segment, so a run that rewrites TWICE across a kill keeps both", () => {
    const first = createSocietyReceiptCarryLedger();
    first.harvest([delegationMessage("call_1", "subtask-1")], []);
    const second = createSocietyReceiptCarryLedger(societyReceiptCarryToJson(first.snapshot()));
    second.harvest([delegationMessage("call_2", "subtask-2")], []);

    expect(second.snapshot().messages).toHaveLength(2);
    expect(societyAnswerQualification([], [], second.snapshot())?.unverifiedCriteria).toBe(2);
  });
});

describe("societyAnswerQualification — the carried lane", () => {
  it("counts receipts that survive ONLY in the carry", () => {
    const result = societyAnswerQualification([], [], createdCarry([delegationMessage("call_1")]));

    expect(result?.unverifiedCriteria).toBe(1);
    expect(result?.failedDelegations).toBe(1);
    expect(result?.notice).toContain("is UNSUPPORTED as a whole");
  });

  it("a delegation present in BOTH the carry and the live transcript is counted ONCE", () => {
    // Compaction keeps the last N raw turns; a delegation inside that window is in both places for a
    // turn. Counting it twice would report "0 of 2 verified" for one member and make the notice a lie
    // in the other direction.
    const message = delegationMessage("call_1");
    const result = societyAnswerQualification([], [message], createdCarry([message]));

    expect(result?.totalCriteria).toBe(1);
    expect(result?.unverifiedCriteria).toBe(1);
  });

  it("a delegation present in BOTH the carry and the tool-result array is counted ONCE", () => {
    const message = delegationMessage("call_1");
    const result = societyAnswerQualification(
      [{
        id: "call_1",
        name: "delegate_to_society",
        ok: false,
        content: { ok: false, executionSucceeded: false, criterionVerificationReceipts: [receipt("unverified")] },
      }],
      [],
      createdCarry([message])
    );

    expect(result?.totalCriteria).toBe(1);
  });

  it("PRECEDENCE: the carry's verbatim copy beats a POINTERED transcript copy of the same call", () => {
    // The admission gate breaks "same call id, same payload": the transcript holds a head/tail
    // elision under the same id as the carry's verbatim message. If the live lane won the dedup, the
    // guard would count the pointer (no receipts) and report nothing — which is the defect, one lane
    // over. Lane order is precedence: toolResults, then the carry, then the possibly-edited transcript.
    const pointered: Message = {
      role: "tool",
      name: "delegate_to_society",
      toolCallId: "call_1",
      content: '{"ok":false,"criterionVerificationRe… [1200 chars elided — call omega_expand(id:"a1")]',
    };
    const result = societyAnswerQualification([], [pointered], createdCarry([delegationMessage("call_1")]));

    expect(result?.unverifiedCriteria).toBe(1);
    expect(result?.totalCriteria).toBe(1);
  });

  it("SELF-ATTACK: an EMPTY carry entry cannot SHADOW the live copy of the same call", () => {
    // The surface the precedence reorder opens, and the first of this program's ten shapes: identity
    // decided by a string the caller supplies. If merely APPEARING in the carry under call id X
    // covered X, a `{}` entry beside a live transcript message that really does carry failed receipts
    // would suppress them — the carry would become a silencer instead of a ledger. So only the ids a
    // lane actually took evidence from cover a later lane.
    const empty: Message = { role: "tool", name: "delegate_to_society", toolCallId: "call_1", content: "{}" };
    const result = societyAnswerQualification([], [delegationMessage("call_1")], createdCarry([empty]));

    expect(result?.unverifiedCriteria).toBe(1);
    expect(result?.failedDelegations).toBe(1);
  });

  it("a carry that dropped receipt-bearing evidence QUALIFIES on its own", () => {
    // The refuse half. Once the ledger knows receipts existed and knows it lost them, silence would be
    // the guard's own blindness buying the answer its confidence.
    const result = societyAnswerQualification([], [], {
      messages: [],
      droppedReceiptBearing: true,
      unclassifiedMessages: 0,
    });

    expect(result).toBeDefined();
    expect(result?.enumerationTruncated).toBe(true);
    expect(result?.notice).toContain("could not be fully enumerated");
  });

  it("an UNCLASSIFIED dropped message alone does not qualify an ordinary run", () => {
    // The false-positive direction, and the difference from the case above: a 5 MB `sql_query` result
    // that a compaction dropped says nothing about a delegation. It keeps exactly the weight the live
    // lane already gives an oversized message — truncation, which only speaks for a delegating run.
    const ordinary = societyAnswerQualification([], [], {
      messages: [],
      droppedReceiptBearing: false,
      unclassifiedMessages: 1,
    });
    expect(ordinary).toBeUndefined();

    const delegating = societyAnswerQualification([], [delegationMessage("call_1")], {
      messages: [],
      droppedReceiptBearing: false,
      unclassifiedMessages: 1,
    });
    expect(delegating?.enumerationTruncated).toBe(true);
  });

  it("an empty carry is byte-identical: no carry, no change", () => {
    expect(societyAnswerQualification([], [], createdCarry([]))).toBeUndefined();
    expect(societyAnswerQualification(
      [{ id: "c1", name: "sql_query", ok: true, content: { rows: [1, 2, 3] } }],
      [],
      createdCarry([])
    )).toBeUndefined();
  });
});

function createdCarry(messages: readonly Message[]) {
  return { messages, droppedReceiptBearing: false, unclassifiedMessages: 0 };
}
