import { describe, expect, it } from "vitest";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { renderChatTurnStatusline } from "./statusline-runtime.js";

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

const BASE_INPUT = {
  json: false,
  isTty: false,
  operatorState: createDefaultChatOperatorState(),
  sessionId: "chat-123",
  projectId: "omega",
  model: "fixture",
  providerId: "fixture",
  turn: 2,
  historyMessages: 4,
  pinnedContexts: 1,
  cost: { inputTokens: 10, outputTokens: 5, usd: 0, priced: false },
  backgroundTasks: [],
  toolCount: 2,
  agentId: "omega-chat",
  learningEnabled: true
} as const;

describe("chat turn statusline runtime", () => {
  it("renders the compact success statusline through the shared runtime helper", () => {
    const out = capture();

    expect(renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: out.stdout },
      responseStatus: "ready"
    })).toBe(true);

    expect(out.text()).toBe("  status: turn=2 | status=ready | model=fixture | session=chat-123 | project=omega | ctx=4msg/1pin | tok=15 | cost=n/a | bg=0\n");
  });

  it("renders failed and interrupted settled turns as blocked statuslines", () => {
    const failed = capture();
    renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: failed.stdout },
      responseStatus: "blocked",
      responseDetail: "failed",
      readiness: "blocked"
    });

    expect(failed.text()).toContain("status=recovery/failed");

    const interrupted = capture();
    renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: interrupted.stdout },
      responseStatus: "blocked",
      responseDetail: "interrupted",
      readiness: "blocked"
    });

    expect(interrupted.text()).toContain("status=recovery/interrupted");
  });

  it("passes active-turn queue totals into the shared statusline", () => {
    const out = capture();
    renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: out.stdout },
      responseStatus: "ready",
      queueSnapshot: {
        protocol: "omega-chat-active-turn-queue/v0",
        status: "active",
        activeTurn: true,
        totals: { queued: 2, afterTurnCommands: 1, nextTurnInputs: 1, loopCommands: 0 },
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
      }
    });

    expect(out.text()).toContain("status=ready | queue=active:2/1next/1cmd | model=fixture");
  });

  it("renders an active empty queue chip during a live turn", () => {
    const out = capture();
    renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: out.stdout },
      responseStatus: "running",
      queueSnapshot: {
        protocol: "omega-chat-active-turn-queue/v0",
        status: "active",
        activeTurn: true,
        totals: { queued: 0, afterTurnCommands: 0, nextTurnInputs: 0, loopCommands: 0 },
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
      }
    });

    expect(out.text()).toContain("status=running | queue=active:0/0next/0cmd | model=fixture");
  });

  it("prints nothing after an ordinary turn on a live terminal (telemetry stays behind /verbose)", () => {
    const ready = capture();
    expect(renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: ready.stdout },
      isTty: true,
      responseStatus: "ready"
    })).toBe(false);
    expect(ready.text()).toBe("");

    const queued = capture();
    expect(renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: queued.stdout },
      isTty: true,
      responseStatus: "queued"
    })).toBe(false);
    expect(queued.text()).toBe("");
  });

  it("prints ONE plain background line on a live terminal when background work is running", () => {
    const out = capture();
    expect(renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: out.stdout },
      isTty: true,
      responseStatus: "ready",
      backgroundTasks: [{ status: "running" }, { status: "running" }]
    })).toBe(true);
    expect(out.text()).toBe("  2 background tasks running · /status for details\n");

    const failed = capture();
    renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: failed.stdout },
      isTty: true,
      responseStatus: "ready",
      backgroundTasks: [{ status: "failed" }]
    });
    expect(failed.text()).toBe("  1 background task needs attention · /status for details\n");
  });

  it("keeps the full telemetry line on a live terminal in verbose mode and for recovery states", () => {
    const verboseState = createDefaultChatOperatorState();
    verboseState.verboseMode = true;
    const verbose = capture();
    expect(renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: verbose.stdout },
      isTty: true,
      operatorState: verboseState,
      responseStatus: "ready"
    })).toBe(true);
    expect(verbose.text()).toContain("status: turn=2 | status=ready");

    const recovery = capture();
    expect(renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: recovery.stdout },
      isTty: true,
      responseStatus: "blocked",
      responseDetail: "failed",
      readiness: "blocked"
    })).toBe(true);
    expect(recovery.text()).toContain("status=recovery/failed");
  });

  it("does not render in json mode or when the operator disables statusline", () => {
    const json = capture();
    expect(renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: json.stdout },
      json: true,
      responseStatus: "ready"
    })).toBe(false);
    expect(json.text()).toBe("");

    const disabled = capture();
    const operatorState = createDefaultChatOperatorState();
    operatorState.statusline = false;
    expect(renderChatTurnStatusline({
      ...BASE_INPUT,
      io: { stdout: disabled.stdout },
      operatorState,
      responseStatus: "ready"
    })).toBe(false);
    expect(disabled.text()).toBe("");
  });
});
