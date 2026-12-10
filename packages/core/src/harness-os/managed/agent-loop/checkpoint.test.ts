import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  readTranscriptCheckpoint,
  readTranscriptCheckpointState,
  transcriptCheckpointPath,
  writePendingTranscriptCheckpoint,
  writeTranscriptCheckpoint,
  writeTranscriptCheckpointOrganActivation
} from "./checkpoint.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("agent-loop transcript checkpoint scopes", () => {
  it("keeps concurrent nested member transcripts isolated from the root and each other", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-scope-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const rootMessages = [{ role: "user" as const, content: "root" }];
    const firstMessages = [{ role: "tool" as const, name: "file_list", toolCallId: "a", content: "first" }];
    const secondMessages = [{ role: "tool" as const, name: "file_write", toolCallId: "b", content: "second" }];

    writeTranscriptCheckpoint(rootDir, rootMessages, 1);
    writeTranscriptCheckpoint(rootDir, firstMessages, 1, "nested:first/member");
    writeTranscriptCheckpoint(rootDir, secondMessages, 1, "nested:second/member");

    expect(readTranscriptCheckpoint(rootDir)).toEqual(rootMessages);
    expect(readTranscriptCheckpoint(rootDir, "nested:first/member")).toEqual(firstMessages);
    expect(readTranscriptCheckpoint(rootDir, "nested:second/member")).toEqual(secondMessages);
    expect(transcriptCheckpointPath(rootDir, "nested:first/member")).not.toContain("first/member");
    expect(transcriptCheckpointPath(rootDir, "nested:first/member")).not.toBe(
      transcriptCheckpointPath(rootDir, "nested:second/member")
    );
  });

  it("preserves the legacy transcript API while updating a bounded activation aggregate", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-activation-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const messages = [{ role: "user" as const, content: "durable" }];

    writeTranscriptCheckpoint(rootDir, messages, 1);
    writeTranscriptCheckpointOrganActivation(rootDir, {
      committed: {
        profileId: "omega-managed-organ-profile/safety-v1",
        configuredSlots: ["rotDetector"],
        runtimeInstances: 2,
        observedEvents: [{ kind: "context.rot.detected", count: 3 }]
      },
      ready: {
        profileId: "omega-managed-organ-profile/safety-v1",
        configuredSlots: ["rotDetector"],
        runtimeInstances: 2,
        observedEvents: [{ kind: "context.rot.detected", count: 4 }]
      }
    });

    expect(readTranscriptCheckpoint(rootDir)).toEqual(messages);
    expect(readTranscriptCheckpointState(rootDir)).toEqual({
      turns: 1,
      messages,
      organActivation: {
        committed: {
          profileId: "omega-managed-organ-profile/safety-v1",
          configuredSlots: ["rotDetector"],
          runtimeInstances: 2,
          observedEvents: [{ kind: "context.rot.detected", count: 3 }]
        },
        ready: {
          profileId: "omega-managed-organ-profile/safety-v1",
          configuredSlots: ["rotDetector"],
          runtimeInstances: 2,
          observedEvents: [{ kind: "context.rot.detected", count: 4 }]
        }
      }
    });
  });

  it("preserves a pending tool turn across activation updates and clears it on turn commit", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-pending-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const pendingMessages = [
      { role: "user" as const, content: "run reviewed action" },
      {
        role: "assistant" as const,
        content: "request review",
        toolCalls: [{ id: "call-reviewed", name: "reviewed_action", arguments: { value: "exact" } }]
      }
    ];

    writePendingTranscriptCheckpoint(rootDir, pendingMessages, 1, undefined, undefined, "Check the reviewed action.");
    writeTranscriptCheckpointOrganActivation(rootDir, {
      committed: {
        profileId: "omega-managed-organ-profile/safety-v1",
        configuredSlots: ["rotDetector"],
        runtimeInstances: 1,
        observedEvents: [{ kind: "context.rot.detected", count: 1 }]
      }
    });

    expect(readTranscriptCheckpointState(rootDir)).toMatchObject({
      turns: 1,
      messages: pendingMessages,
      pendingToolTurn: { index: 1, reasoning: "Check the reviewed action." },
      organActivation: { committed: { runtimeInstances: 1 } }
    });

    const committedMessages = [
      ...pendingMessages,
      { role: "tool" as const, name: "reviewed_action", toolCallId: "call-reviewed", content: "ok" }
    ];
    writeTranscriptCheckpoint(rootDir, committedMessages, 2);
    const committed = readTranscriptCheckpointState(rootDir);
    expect(committed).toMatchObject({ turns: 2, messages: committedMessages });
    expect(committed?.pendingToolTurn).toBeUndefined();
  });

  it("fails closed when a pending approval transcript cannot be persisted", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-strict-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const invalidWorkspace = path.join(rootDir, "workspace-file");
    writeFileSync(invalidWorkspace, "not a directory", "utf8");
    const pendingMessages = [{
      role: "assistant" as const,
      content: "request review",
      toolCalls: [{ id: "call-reviewed", name: "reviewed_action", arguments: {} }]
    }];

    expect(() => writePendingTranscriptCheckpoint(invalidWorkspace, pendingMessages, 0)).toThrow();
    expect(() => writeTranscriptCheckpoint(invalidWorkspace, pendingMessages, 0)).not.toThrow();
  });

  it("keeps legacy pending markers readable and rejects malformed surfaced reasoning", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-pending-compat-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const pendingMessages = [{
      role: "assistant" as const,
      content: "request review",
      toolCalls: [{ id: "call-reviewed", name: "reviewed_action", arguments: {} }]
    }];

    writePendingTranscriptCheckpoint(rootDir, pendingMessages, 0);
    expect(readTranscriptCheckpointState(rootDir)?.pendingToolTurn).toEqual({ index: 0 });
    expect(() =>
      writePendingTranscriptCheckpoint(rootDir, pendingMessages, 0, undefined, undefined, "")
    ).toThrow(/reasoning must be non-empty and bounded/);
    expect(() =>
      writePendingTranscriptCheckpoint(
        rootDir,
        pendingMessages,
        0,
        undefined,
        undefined,
        "x".repeat(256 * 1024 + 1)
      )
    ).toThrow(/reasoning must be non-empty and bounded/);
  });

  it("drops malformed activation metadata without making a valid transcript unreadable", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-malformed-activation-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const messages = [{ role: "user" as const, content: "still-readable" }];
    const target = transcriptCheckpointPath(rootDir);
    writeTranscriptCheckpoint(rootDir, messages, 1);
    writeFileSync(target, JSON.stringify({
      protocol: "omega-agent-loop-transcript/v1",
      turns: 1,
      messages,
      organActivation: {
        committed: {
          profileId: "omega-managed-organ-profile/safety-v1",
          configuredSlots: ["rotDetector"],
          runtimeInstances: 1,
          observedEvents: [{ kind: "context.rot.detected", count: 0 }]
        }
      }
    }), "utf8");

    expect(readTranscriptCheckpoint(rootDir)).toEqual(messages);
    expect(readTranscriptCheckpointState(rootDir)).toEqual({ turns: 1, messages });
  });
});

// ---------------------------------------------------------------------------
// GATE-CMP-022 round 7 — the transcript in this file is NOT append-only.
//
// `OmegaRuntime`'s context manager rewrites `messages` in place on a compact / freshStart, and
// `onTurnCommitted` then writes THIS file from the rewritten array. A delegation whose children all
// failed verification is folded into a prose progress summary and stops existing here — and a run
// resumed from the file answers as if it had succeeded. The receipt carry-over rides beside the
// transcript so that cannot happen; these tests hold every writer to carrying it forward.
// ---------------------------------------------------------------------------

const RECEIPT_CARRY = {
  protocol: "omega-society-receipt-carry/v0" as const,
  messages: [{
    role: "tool" as const,
    name: "delegate_to_society",
    toolCallId: "call_before_compaction",
    content: JSON.stringify({ ok: false, executionSucceeded: false })
  }],
  droppedReceiptBearing: false,
  unclassifiedMessages: 0
};

describe("agent-loop transcript checkpoint — receipt carry-over", () => {
  it("round-trips beside a transcript the compaction already emptied of receipts", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-carry-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const compacted = [
      { role: "system" as const, content: "anchor" },
      { role: "user" as const, content: "[PROGRESS SUMMARY] the team was engaged" }
    ];

    writeTranscriptCheckpoint(rootDir, compacted, 3, undefined, undefined, RECEIPT_CARRY);

    const state = readTranscriptCheckpointState(rootDir);
    expect(state?.messages).toEqual(compacted);
    expect(state?.receiptCarry?.messages).toHaveLength(1);
    expect(state?.receiptCarry?.messages[0]!.toolCallId).toBe("call_before_compaction");
  });

  it("EVERY writer carries it forward — a later partial write may not erase it", () => {
    // This file is rebuilt field-by-field by three different writers. `organActivation` already had to
    // be threaded through all of them; a ledger that only the turn-committed writer knew about would
    // cease to exist the moment an organ-activation write or an approval suspension landed after it.
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-carry-writers-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const messages = [{ role: "user" as const, content: "still here" }];
    writeTranscriptCheckpoint(rootDir, messages, 1, undefined, undefined, RECEIPT_CARRY);

    // 1. a transcript write that knows nothing about the ledger
    writeTranscriptCheckpoint(rootDir, messages, 2);
    expect(readTranscriptCheckpointState(rootDir)?.receiptCarry?.messages).toHaveLength(1);

    // 2. an organ-activation-only write, which rebuilds the whole file from `prior`
    writeTranscriptCheckpointOrganActivation(rootDir, {
      committed: {
        profileId: "omega-managed-organ-profile/safety-v1",
        configuredSlots: ["rotDetector"],
        runtimeInstances: 1,
        observedEvents: [{ kind: "context.rot.detected", count: 0 }]
      }
    });
    expect(readTranscriptCheckpointState(rootDir)?.receiptCarry?.messages).toHaveLength(1);

    // 3. an approval suspension, which writes a pending-tool-turn file
    writePendingTranscriptCheckpoint(
      rootDir,
      [{ role: "assistant" as const, content: "", toolCalls: [{ id: "call_9", name: "shell", arguments: {} }] }],
      3
    );
    expect(readTranscriptCheckpointState(rootDir)?.receiptCarry?.messages).toHaveLength(1);
  });

  it("a v1 file written before this existed reads back without one, and without throwing", () => {
    // The existing-install half, stated rather than hidden: a checkpoint already on disk carries no
    // ledger, so a run resumed from it is exactly as blind as it was. That is not repairable here —
    // the receipts were gone from disk before any of this code could see them.
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-carry-legacy-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const messages = [{ role: "user" as const, content: "legacy" }];
    writeTranscriptCheckpoint(rootDir, messages, 1);
    writeFileSync(transcriptCheckpointPath(rootDir), JSON.stringify({
      protocol: "omega-agent-loop-transcript/v1",
      turns: 1,
      messages
    }), "utf8");

    expect(readTranscriptCheckpointState(rootDir)).toEqual({ turns: 1, messages });
  });

  it("a corrupt ledger does not brick the transcript it rides beside", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-carry-corrupt-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const messages = [{ role: "user" as const, content: "still-readable" }];
    writeTranscriptCheckpoint(rootDir, messages, 1);
    writeFileSync(transcriptCheckpointPath(rootDir), JSON.stringify({
      protocol: "omega-agent-loop-transcript/v1",
      turns: 1,
      messages,
      receiptCarry: { protocol: "something-else/v1", messages: 42 }
    }), "utf8");

    expect(readTranscriptCheckpoint(rootDir)).toEqual(messages);
    expect(readTranscriptCheckpointState(rootDir)?.receiptCarry).toBeUndefined();
  });
});

describe("agent-loop transcript checkpoint — member model attribution", () => {
  const pending = [{
    role: "assistant" as const,
    content: "request review",
    toolCalls: [{ id: "call-reviewed", name: "reviewed_action", arguments: {} }]
  }];
  const fallback = { attempted: true, served: { providerId: "backup-vendor", modelId: "backup-model" } } as const;
  const subsequent = { attempted: true, served: { providerId: "primary-vendor", modelId: "primary-model" } } as const;

  it("preserves attribution across partial writes and accepts a newer member response", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-member-attribution-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const messages = [{ role: "user" as const, content: "Delegate and seek review." }];

    writeTranscriptCheckpoint(rootDir, messages, 1, undefined, undefined, undefined, fallback);
    expect(readTranscriptCheckpointState(rootDir)?.memberModelAttribution).toEqual(fallback);
    writePendingTranscriptCheckpoint(rootDir, pending, 1);
    expect(readTranscriptCheckpointState(rootDir)?.memberModelAttribution).toEqual(fallback);

    writeTranscriptCheckpointOrganActivation(rootDir, {
      committed: { profileId: "fixture", configuredSlots: ["rotDetector"], runtimeInstances: 1, observedEvents: [] }
    });
    expect(readTranscriptCheckpointState(rootDir)).toMatchObject({
      pendingToolTurn: { index: 1 },
      memberModelAttribution: fallback
    });

    writePendingTranscriptCheckpoint(rootDir, pending, 1, undefined, undefined, undefined, undefined, subsequent);
    expect(readTranscriptCheckpointState(rootDir)?.memberModelAttribution).toEqual(subsequent);
    writeTranscriptCheckpoint(rootDir, messages, 2);
    expect(readTranscriptCheckpointState(rootDir)?.memberModelAttribution).toEqual(subsequent);
  });

  it("keeps the attempt but discards an invalid serving identity on write and read", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "omega-checkpoint-member-attribution-invalid-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
    const messages = [{ role: "user" as const, content: "readable" }];
    const oversized = { attempted: true, served: { providerId: "backup-vendor", modelId: "é".repeat(257) } } as const;

    writeTranscriptCheckpoint(rootDir, messages, 1, undefined, undefined, undefined, oversized);
    const target = transcriptCheckpointPath(rootDir);
    expect(JSON.parse(readFileSync(target, "utf8")).memberModelAttribution).toEqual({ attempted: true });
    writeFileSync(target, JSON.stringify({
      protocol: "omega-agent-loop-transcript/v1",
      turns: 1,
      messages,
      memberModelAttribution: { attempted: true, served: { providerId: 8, modelId: "valid-model" } }
    }), "utf8");
    expect(readTranscriptCheckpointState(rootDir)).toEqual({ turns: 1, messages, memberModelAttribution: { attempted: true } });
  });
});
