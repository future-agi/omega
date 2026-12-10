import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentMailboxDelivery, AgentMailboxSession } from "@omega/core";
import {
  OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
  delegatedWorkMailboxWorkerControlAnswerFromCommand,
  delegatedWorkMailboxWorkerControlAnswerCommand,
  delegatedWorkMailboxWorkerControlFilePath,
  delegatedWorkMailboxWorkerControlResponderProfileFromValue,
  delegatedWorkMailboxWorkerControlEnv
} from "./delegated-work-mailbox-control.js";
import type { DelegatedWorkMailboxWorkerEvent } from "./delegated-work-mailbox-events.js";

describe("delegated-work mailbox worker control helpers", () => {
  it("parses responder profiles and derives control file/env settings", () => {
    const profile = delegatedWorkMailboxWorkerControlResponderProfileFromValue({
      protocol: "omega-worker-control-responder-profile/v0",
      id: "review-responder",
      answerCommand: { command: "node", args: ["answer.js"], cwd: ".", timeoutMs: "2500" },
      controlFile: "control/worker.jsonl",
      evidenceRefs: "proof:a, proof:b",
      artifactRefs: ["artifact:a"],
      metadata: { policy: "review" }
    }, "/tmp/profile.json");

    expect(profile).toMatchObject({
      id: "review-responder",
      profilePath: "/tmp/profile.json",
      controlFile: "control/worker.jsonl",
      answerCommand: {
        command: "node",
        args: ["answer.js"],
        cwd: ".",
        timeoutMs: 2500
      },
      evidenceRefs: ["proof:a", "proof:b"],
      artifactRefs: ["artifact:a"],
      metadata: { policy: "review" }
    });
    const delivery = testDelivery();
    const controlPath = delegatedWorkMailboxWorkerControlFilePath([], "/workspace", delivery, profile);
    expect(controlPath).toBe(path.resolve("/workspace", "control/worker.jsonl"));
    expect(delegatedWorkMailboxWorkerControlEnv(controlPath)).toEqual({
      OMEGA_WORKER_CONTROL_FILE: controlPath,
      OMEGA_WORKER_CONTROL_PROTOCOL: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL
    });
  });

  it("uses CLI command answers before profile commands", () => {
    const profile = delegatedWorkMailboxWorkerControlResponderProfileFromValue({
      protocol: "omega-worker-control-responder-profile/v0",
      answerCommand: "profile-command"
    }, undefined);
    const command = delegatedWorkMailboxWorkerControlAnswerCommand([
      "--worker-control-answer-command",
      "cli-command",
      "--worker-control-answer-arg",
      "one"
    ], profile);

    expect(command).toMatchObject({
      command: "cli-command",
      args: ["one"],
      source: "cli"
    });
  });

  it("executes answer commands with worker question payloads", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-control-helper-"));
    try {
      const command = delegatedWorkMailboxWorkerControlAnswerCommand([
        "--worker-control-answer-command",
        process.execPath,
        "--worker-control-answer-arg",
        "-e",
        "--worker-control-answer-arg",
        "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const p=JSON.parse(input);process.stdout.write(JSON.stringify({content:'answer '+p.question.content,evidenceRefs:['proof:cmd'],metadata:{seen:p.protocol}}));});",
        "--worker-control-answer-cwd",
        tmp
      ]);
      expect(command).toBeDefined();
      const answer = await delegatedWorkMailboxWorkerControlAnswerFromCommand({
        args: [],
        session: testSession(),
        delivery: testDelivery(),
        workerEvent: testWorkerEvent(),
        workerEventDelivery: { ...testDelivery(), id: "question-delivery", parentDeliveryId: "delivery-1" },
        claimerId: "agent:worker",
        claimerKind: "subagent",
        cwd: tmp
      }, command!);

      expect(answer).toMatchObject({
        content: "answer Which shard?",
        source: "command",
        evidenceRefs: ["proof:cmd"],
        metadata: expect.objectContaining({
          seen: OMEGA_WORKER_CONTROL_CHANNEL_PROTOCOL,
          workerControlAnswerCommand: process.execPath,
          workerControlAnswerCommandSource: "cli",
          workerControlAnswerExitCode: 0
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function testSession(): AgentMailboxSession {
  return {
    protocol: "omega-agent-mailbox-session/v0",
    id: "session-1",
    fingerprint: "session-fingerprint",
    status: "open",
    objective: "test",
    createdAt: "2026-06-04T00:00:00.000Z",
    updatedAt: "2026-06-04T00:00:00.000Z",
    participants: [],
    evidenceRefs: []
  };
}

function testDelivery(): AgentMailboxDelivery {
  return {
    protocol: "omega-agent-mailbox-delivery/v0",
    id: "delivery-1",
    fingerprint: "delivery-fingerprint",
    sessionId: "session-1",
    sequence: 1,
    status: "claimed",
    message: {
      id: "message-1",
      from: { id: "agent:main", kind: "agent" },
      to: { id: "agent:worker", kind: "subagent" },
      intent: "delegation",
      content: "task",
      timestamp: "2026-06-04T00:00:00.000Z"
    },
    createdAt: "2026-06-04T00:00:00.000Z",
    updatedAt: "2026-06-04T00:00:00.000Z",
    requiresAck: true,
    attempts: 1,
    evidenceRefs: []
  };
}

function testWorkerEvent(): DelegatedWorkMailboxWorkerEvent {
  return {
    kind: "question",
    content: "Which shard?",
    contextRefs: [],
    memoryRefs: [],
    artifactRefs: [],
    evidenceRefs: [],
    traceRefs: [],
    metadata: {},
    source: "stdout",
    lineNumber: 1,
    index: 1,
    prefix: "OMEGA_TURN"
  };
}
