import { describe, expect, it } from "vitest";
import type { ChatActiveTurnQueueSnapshot } from "./active-turn-command-queue.js";
import {
  createChatActiveTurnActivity,
  queueActivityCounts
} from "./active-turn-activity.js";
import { noteLocalModelWait } from "../connect/local-model-wait.js";
import { answerCheckWait, noteAnswerCheck } from "./answer-check-wait.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

function queueSnapshot(input: {
  readonly queued?: number;
  readonly nextTurnInputs?: number;
  readonly afterTurnCommands?: number;
  readonly loopCommands?: number;
} = {}): ChatActiveTurnQueueSnapshot {
  const nextTurnInputs = input.nextTurnInputs ?? 0;
  const afterTurnCommands = input.afterTurnCommands ?? 0;
  const loopCommands = input.loopCommands ?? 0;
  return {
    protocol: "omega-chat-active-turn-queue/v0",
    status: "active",
    activeTurn: true,
    totals: {
      queued: input.queued ?? nextTurnInputs + afterTurnCommands + loopCommands,
      afterTurnCommands,
      nextTurnInputs,
      loopCommands
    },
    items: [],
    policy: {
      commandOnlySlash: "drain-after-active-turn",
      promptText: "next-model-turn",
      modelTurnSlash: "next-model-turn",
      unknownSlash: "next-model-turn",
      stopCancel: "abort-active-turn"
    },
    inspect: {
      command: "/queue --json",
      activity: "/activity --json",
      status: "/status --json"
    },
    safety: {
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

describe("active turn activity helper", () => {
  it("derives live queue counts from active-turn queue snapshots", () => {
    expect(queueActivityCounts(queueSnapshot({
      nextTurnInputs: 2,
      afterTurnCommands: 1,
      loopCommands: 1
    }))).toEqual({
      queuedInputs: 2,
      queuedCommands: 2
    });
  });

  it("refreshes the working frame when queued input changes during an active turn", () => {
    const out = capture();
    const idle = queueSnapshot();
    const queued = queueSnapshot({ nextTurnInputs: 1, afterTurnCommands: 1 });
    const activity = createChatActiveTurnActivity({
      io: { stdout: out.stdout },
      enabled: true,
      turn: 1,
      model: "fixture",
      maxAttempts: 3,
      getQueueSnapshot: () => idle,
      interruptHint: "Ctrl-C, /stop, or /cancel to interrupt"
    });

    activity.start();
    activity.refresh(queued);
    activity.set({ phase: "thinking", attempt: 1 });
    activity.stop();

    const text = out.text();
    expect(text).toContain("turn 1 queued: waiting for model");
    expect(text).toContain("queue=2 local (1 next, 1 cmd)");
    expect(text).toContain("turn 1 thinking");
    expect(text).toContain("\r  \u001b[K");
  });

  it("says what a local server does while the call waits on it, not while a tool runs", () => {
    const out = capture();
    const activity = createChatActiveTurnActivity({
      io: { stdout: out.stdout },
      enabled: true,
      turn: 3,
      model: "fixture-local",
      maxAttempts: 1,
      getQueueSnapshot: () => queueSnapshot(),
      interruptHint: "Ctrl-C"
    });
    const endNote = noteLocalModelWait("fixture-local", "the server is loading the model");
    activity.start();
    expect(out.text()).toContain("turn 3 the server is loading the model");
    activity.set({ phase: "tool", toolName: "file_read", toolIndex: 1, toolCount: 1 });
    expect(out.text()).toContain("turn 3 running tool: file_read");
    endNote();
    activity.set({ phase: "thinking", attempt: 1 });
    expect(out.text()).toContain("turn 3 thinking");
    expect(out.text()).not.toContain("checking");
    const endCheck = noteAnswerCheck();
    activity.set({ phase: "thinking", attempt: 1, detail: "working" });
    expect(out.text()).toContain("turn 3 checking the answer");
    endCheck();
    expect(answerCheckWait()).toBeUndefined();
    activity.stop();
  });

  it("keeps tool and composing transitions on the same indicator", () => {
    const out = capture();
    const activity = createChatActiveTurnActivity({
      io: { stdout: out.stdout },
      enabled: true,
      turn: 2,
      model: "fixture-tools",
      maxAttempts: 1,
      getQueueSnapshot: () => queueSnapshot(),
      interruptHint: "Ctrl-C"
    });

    activity.start();
    activity.set({ phase: "tool", toolName: "file_read", toolIndex: 1, toolCount: 2 });
    activity.set({ phase: "composing", toolCount: 2 });
    activity.stop();

    const text = out.text();
    expect(text).toContain("turn 2 running tool: file_read");
    expect(text).toContain("tool=1/2");
    expect(text).toContain("turn 2 streaming answer");
    expect(text).toContain("tools=2");
  });

  it("renders retrying and blocked active-turn states with recovery details", () => {
    const out = capture();
    const activity = createChatActiveTurnActivity({
      io: { stdout: out.stdout },
      enabled: true,
      turn: 4,
      model: "fixture-retry",
      maxAttempts: 4,
      getQueueSnapshot: () => queueSnapshot(),
      interruptHint: "Ctrl-C, /stop, or /cancel to interrupt"
    });

    activity.start();
    activity.set({ phase: "retrying", attempt: 2, detail: "rate limited" });
    activity.set({ phase: "blocked", detail: "provider unavailable" });
    activity.stop();

    const text = out.text();
    expect(text).toContain("[retrying] turn 4 retrying provider request");
    expect(text).toContain("status=retrying | queue=0/0next/0cmd | attempt=2/4 | rate limited");
    expect(text).toContain("next=bounded retry attempt");
    expect(text).toContain("[blocked] turn 4 needs action");
    expect(text).toContain("status=blocked | queue=0/0next/0cmd | model=fixture-retry | provider unavailable");
    expect(text).toContain("next=operator action");
  });

  it("does not write when disabled", () => {
    const out = capture();
    const activity = createChatActiveTurnActivity({
      io: { stdout: out.stdout },
      enabled: false,
      turn: 1,
      model: "fixture",
      maxAttempts: 1,
      getQueueSnapshot: () => queueSnapshot(),
      interruptHint: "Ctrl-C"
    });

    activity.start();
    activity.refresh();
    activity.set({ phase: "thinking" });
    activity.stop();

    expect(out.text()).toBe("");
  });
});
