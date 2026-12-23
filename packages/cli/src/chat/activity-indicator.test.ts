import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import { OutputMaskStream } from "../output-mask-stream.js";
import {
  createChatActivityIndicator,
  describeChatActivity,
  renderChatActivityFrame
} from "./activity-indicator.js";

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

function visibleActivityLine(frame: string): string {
  return frame.replace(/^\r/, "").replace(/\u001b\[K$/, "");
}

describe("chat activity indicator", () => {
  it("describes phase-aware turn activity for queued, running, streaming, and blocked states", () => {
    expect(describeChatActivity({
      phase: "waiting",
      turn: 2,
      model: "fixture",
      attempt: 1,
      maxAttempts: 3
    })).toEqual({
      state: "queued",
      label: "turn 2 queued: waiting for model",
      hint: "status=queued | queue=0/0next/0cmd | model=fixture | attempt=1/3 | next=first model event | input: text queues next; command slash drains after turn | Ctrl-C, /stop, or /cancel to interrupt"
    });
    expect(describeChatActivity({
      phase: "thinking",
      turn: 2,
      model: "fixture",
      attempt: 1,
      maxAttempts: 3
    })).toEqual({
      state: "running",
      label: "turn 2 thinking",
      hint: "status=running | queue=0/0next/0cmd | model=fixture | attempt=1/3 | next=first text or tool call | input: text queues next; command slash drains after turn | Ctrl-C, /stop, or /cancel to interrupt"
    });
    expect(describeChatActivity({
      phase: "tool",
      turn: 2,
      model: "fixture",
      toolName: "file_read",
      toolIndex: 1
    })).toEqual({
      state: "running",
      label: "turn 2 running tool: file_read",
      hint: "status=running | queue=0/0next/0cmd | tool=1 | next=tool result | model=fixture | input: text queues next; command slash drains after turn | Ctrl-C, /stop, or /cancel to interrupt"
    });
    expect(describeChatActivity({
      phase: "composing",
      turn: 2,
      model: "fixture",
      toolCount: 1
    })).toEqual({
      state: "streaming",
      label: "turn 2 streaming answer",
      hint: "status=streaming | queue=0/0next/0cmd | model=fixture | next=live answer text | tools=1 | input: text queues next; command slash drains after turn | Ctrl-C, /stop, or /cancel to interrupt"
    });
    expect(describeChatActivity({
      phase: "retrying",
      turn: 2,
      model: "fixture",
      attempt: 2,
      maxAttempts: 3,
      detail: "rate limited"
    })).toEqual({
      state: "retrying",
      label: "turn 2 retrying provider request",
      hint: "status=retrying | queue=0/0next/0cmd | attempt=2/3 | rate limited | next=bounded retry attempt | input: text queues next; command slash drains after turn | Ctrl-C, /stop, or /cancel to interrupt"
    });
    expect(describeChatActivity({
      phase: "blocked",
      turn: 2,
      model: "fixture",
      detail: "provider unavailable"
    })).toEqual({
      state: "blocked",
      label: "turn 2 needs action",
      hint: "status=blocked | queue=0/0next/0cmd | model=fixture | provider unavailable | next=operator action | inspect /activity --json or /status --json"
    });
  });

  it("a one-shot's live line names nothing to type: no queue, no typed-input hint, no slash command", () => {
    // `omega chat "hello"` reads no more input (ChatCommandIo.oneShot): "text queues next", "queue=" and
    // "/activity" pointed at a prompt that does not exist; chat-command.ts passes "Ctrl-C to interrupt".
    for (const phase of ["waiting", "thinking", "tool", "composing", "retrying", "blocked"] as const) {
      const { hint } = describeChatActivity({
        phase,
        turn: 1,
        model: "qwen2.5:3b",
        attempt: 2,
        maxAttempts: 4,
        toolName: "file_read",
        detail: "provider retry",
        queuedInputs: 0,
        queuedCommands: 0,
        interruptHint: "Ctrl-C to interrupt",
        oneShot: true
      });
      expect(hint, phase).not.toMatch(/queue=|text queues next|(^|[\s|])\/[a-z]/u);
      const interactive = describeChatActivity({ phase, turn: 1, model: "qwen2.5:3b", queuedInputs: 0, queuedCommands: 0 }).hint;
      expect(interactive, phase).toContain("queue=");
    }
  });

  it("adds a first-response hint only to the first waiting turn", () => {
    expect(describeChatActivity({
      phase: "waiting",
      turn: 1,
      model: "fixture",
      attempt: 1,
      maxAttempts: 3
    })).toEqual({
      state: "queued",
      label: "turn 1 queued: waiting for model",
      hint: "status=queued | queue=0/0next/0cmd | model=fixture | attempt=1/3 | next=first model event | first response can take a moment | input: text queues next; command slash drains after turn | Ctrl-C, /stop, or /cancel to interrupt"
    });

    expect(describeChatActivity({
      phase: "waiting",
      turn: 2,
      model: "fixture",
      attempt: 1,
      maxAttempts: 3
    }).hint).not.toContain("first response can take a moment");
  });

  it("surfaces queued input and command counts in live activity hints", () => {
    expect(describeChatActivity({
      phase: "thinking",
      turn: 3,
      model: "fixture",
      queuedInputs: 2,
      queuedCommands: 1
    })).toEqual({
      state: "running",
      label: "turn 3 thinking",
      hint: "status=running | queue=3/2next/1cmd | model=fixture | next=first text or tool call | queue=3 local (2 next, 1 cmd) | input: text queues next; command slash drains after turn | Ctrl-C, /stop, or /cancel to interrupt"
    });
  });

  it("keeps provider and tool details single-line and bounded for terminal rendering", () => {
    expect(describeChatActivity({
      phase: "retrying",
      turn: 4,
      model: "fixture",
      attempt: 2,
      maxAttempts: 4,
      detail: "provider failed\nwith rate limit | retry-after=1"
    })).toEqual({
      state: "retrying",
      label: "turn 4 retrying provider request",
      hint: "status=retrying | queue=0/0next/0cmd | attempt=2/4 | provider failed with rate limit / retry-after=1 | next=bounded retry attempt | input: text queues next; command slash drains after turn | Ctrl-C, /stop, or /cancel to interrupt"
    });

    expect(describeChatActivity({
      phase: "tool",
      turn: 4,
      model: "fixture",
      toolName: "shell\nrun | unsafe",
      toolIndex: 2,
      toolCount: 5
    })).toEqual({
      state: "running",
      label: "turn 4 running tool: shell run / unsafe",
      hint: "status=running | queue=0/0next/0cmd | tool=2/5 | next=tool result | model=fixture | input: text queues next; command slash drains after turn | Ctrl-C, /stop, or /cancel to interrupt"
    });
  });

  it("renders a single-line working frame that can be cleared before streamed text", () => {
    expect(renderChatActivityFrame({
      frame: "-",
      label: "thinking fixture",
      elapsedMs: 1500,
      hint: "Ctrl-C to interrupt"
    })).toBe("\r  - thinking fixture 1s | Ctrl-C to interrupt\u001b[K");

    const out = capture();
    let clock = 10_000;
    const indicator = createChatActivityIndicator({
      io: { stdout: out.stdout },
      enabled: true,
      label: "thinking fixture",
      hint: "Ctrl-C to interrupt",
      intervalMs: 1000,
      now: () => clock
    });

    indicator.start();
    clock += 2500;
    indicator.setLabel("running file_read", "waiting for tool result");
    indicator.stop();

    expect(out.text()).toContain("\r  ⠋ thinking fixture 0s | Ctrl-C to interrupt\u001b[K");
    expect(out.text()).toContain("\r  ⠙ running file_read 0s | waiting for tool result\u001b[K");
    expect(out.text()).toContain("\r  \u001b[K");
  });

  it("clears its line in one write through the output mask, so the next text on stderr keeps its first letter", () => {
    const mask = new OutputMaskStream({ always: [], triggers: [], gated: () => [], placeholder: "[redacted]", candidateRuns: true });
    let screen = "";
    const indicator = createChatActivityIndicator({
      io: { stdout: { write: (text: string) => { screen += mask.push(text); return true; } } },
      enabled: true,
      label: "starting omega chat"
    });
    indicator.start();
    indicator.stop();
    screen += "No model is connected";
    expect(screen.endsWith("\u001b[K\r  No model is connected")).toBe(true);
    expect(mask.flush()).toBe("");
  });

  it("truncates activity frames to the terminal width", () => {
    const frame = renderChatActivityFrame({
      frame: "-",
      label: "turn 1 waiting for an extremely long model identifier",
      state: "queued",
      elapsedMs: 0,
      hint: "model=fixture-with-a-very-long-name | Ctrl-C or /cancel to interrupt",
      maxWidth: 40
    });

    expect(frame).toBe("\r  - [queued] turn 1 waiting for an ex...\u001b[K");
    expect(visibleActivityLine(frame)).toHaveLength(40);
  });

  it("fits a wide-character progress label to the terminal in display cells", () => {
    const frame = renderChatActivityFrame({
      frame: "-", label: `turn 1 script osr-aaaaaaaaaaaaaaaa · phase ${"界".repeat(24)}`,
      state: "running", elapsedMs: 0, hint: "Ctrl-C to interrupt", maxWidth: 80
    });
    expect(stringWidth(visibleActivityLine(frame))).toBeLessThanOrEqual(80);
  });

  it("bounds every deterministic activity state to the terminal width", () => {
    for (const state of ["queued", "running", "streaming", "retrying", "blocked"] as const) {
      const frame = renderChatActivityFrame({
        frame: "=>",
        label: "turn 22 handling a deliberately long terminal chat response label",
        state,
        elapsedMs: 65_000,
        hint: "model=fixture-with-a-long-name | Ctrl-C or /cancel to interrupt",
        maxWidth: 52
      });

      expect(visibleActivityLine(frame).length).toBeLessThanOrEqual(52);
      expect(visibleActivityLine(frame)).toContain(`[${state}`);
    }
  });

  it("does not write when disabled", () => {
    const out = capture();
    const indicator = createChatActivityIndicator({
      io: { stdout: out.stdout },
      enabled: false,
      label: "working fixture"
    });

    indicator.start();
    indicator.stop();

    expect(out.text()).toBe("");
  });
});
