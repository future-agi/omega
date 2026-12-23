import { createRetryingModelProvider, type ModelProvider, type RunOutput } from "@omega/core";
import { describe, expect, it } from "vitest";
import type { ChatActiveTurnActivity, ChatActiveTurnActivityUpdate } from "../chat/active-turn-activity.js";
import type { ChatCommandIo } from "../chat/types.js";
import {
  runChatCommandTurnRuntime,
  type ChatCommandTurnRuntimeHooks,
} from "./run-turn.js";

function makeRunOutput(overrides: Partial<RunOutput> = {}): RunOutput {
  return {
    id: "run-1",
    agentId: "agent-chat",
    sessionId: "session-1",
    content: "done",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-1",
    ...overrides,
  };
}

function makeIo(): { readonly io: ChatCommandIo; readonly text: () => string } {
  let output = "";
  return {
    io: {
      stdout: {
        write(chunk: string) {
          output += chunk;
          return true;
        },
      },
    },
    text: () => output,
  };
}

function makeActivity(): {
  readonly activity: ChatActiveTurnActivity;
  readonly updates: ChatActiveTurnActivityUpdate[];
  readonly stopped: () => number;
} {
  const updates: ChatActiveTurnActivityUpdate[] = [];
  let stopCount = 0;
  return {
    activity: {
      refresh: () => undefined,
      set: (next) => { updates.push(next); },
      start: () => undefined,
      stop: () => { stopCount += 1; },
    },
    updates,
    stopped: () => stopCount,
  };
}

describe("chat command turn runtime", () => {
  it("tells a person, and no script, which lines a write took from a version the chat had not seen", async () => {
    const written = async (chat: Partial<ChatCommandIo>, seen = false): Promise<string> => {
      const { io, text } = makeIo();
      await runChatCommandTurnRuntime({
        io: { ...io, ...chat },
        activity: makeActivity().activity,
        controller: new AbortController(),
        json: false,
        turnRich: false,
        turnLiveStream: false,
        verboseTools: false,
        maxRetries: 0,
        sleep: async () => undefined,
        run: async (hooks: ChatCommandTurnRuntimeHooks) => {
          const lines = Array.from({ length: 12 }, (_, index) => `-other ${index}\n`).join("");
          hooks.onToolResult({
            id: "call-1", name: "file_write", ok: true,
            content: { path: "notes.txt", bytes: 4, ...(seen ? {} : { changedSinceRead: true, replacedDiff: `--- a/notes.txt\n+++ b/notes.txt\n@@ -1,12 +1 @@\n${lines}+mine` }) }
          });
          return makeRunOutput();
        }
      });
      return text();
    };
    const plain = await written({ isTty: true }, true);
    const shown = await written({ isTty: true });
    expect(shown.startsWith(plain)).toBe(true);
    expect(shown.slice(plain.length)).toBe(
      "  notes.txt had changed since this chat last read it, for example in another chat. This write replaced that version. These lines are gone:\n" +
      `${Array.from({ length: 10 }, (_, index) => `    -other ${index}\n`).join("")}    …\n`
    );
    expect(await written({ isTty: false })).toBe(plain);
    expect(await written({ isTty: true, oneShot: true })).toBe(plain);
  });

  it("names a web page in the reply when a request inside the turn is sent again", async () => {
    const { io, text } = makeIo();
    const { activity, updates } = makeActivity();
    let sendAgain: ((error: unknown) => void) | undefined;
    await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 3,
      resends: {
        listen: (listener) => {
          sendAgain = (error) => listener.waiting(1, error);
          return () => undefined;
        },
      },
      sleep: async () => undefined,
      run: async () => {
        sendAgain?.(
          new Error("Model provider bedrock:amazon.nova-lite-v1:0 failed: 502 <html><body>Bad</body></html>"),
        );
        return makeRunOutput();
      },
    });
    const detail = "502 with a web page in place of an answer";
    expect(text()).toContain(`↻ transient error (${detail}); retrying 1/3…`);
    expect(updates).toContainEqual({ phase: "retrying", attempt: 2, detail });
  });

  it("streams text, records tool calls, renders tool results, and captures completed content", async () => {
    const { io, text } = makeIo();
    const { activity, updates, stopped } = makeActivity();

    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 0,
      sleep: async () => undefined,
      run: async (hooks: ChatCommandTurnRuntimeHooks) => {
        hooks.onModelStreamEvent({ kind: "model.stream.started" });
        hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "hello" });
        hooks.onModelStreamEvent({
          kind: "model.stream.tool_call",
          toolCall: { id: "call-1", name: "file_read", arguments: { path: "README.md" } },
        });
        hooks.onToolResult({
          id: "result-1",
          name: "file_read",
          ok: true,
          content: { content: "line 1\nline 2" },
        });
        hooks.onModelStreamEvent({ kind: "model.stream.completed", response: { content: "hello final" } });
        return makeRunOutput({ content: "hello final" });
      },
    });

    expect(result.output?.id).toBe("run-1");
    expect(result.runError).toBeUndefined();
    expect(result.streamed).toBe("hello");
    expect(result.completedContent).toBe("hello final");
    expect(result.toolCalls).toEqual([
      expect.objectContaining({ id: "call-1", name: "file_read" }),
    ]);
    expect(result.toolResults).toEqual([
      expect.objectContaining({ id: "result-1", name: "file_read", ok: true }),
    ]);
    expect(text()).toContain("hello");
    expect(text()).toContain("read README.md");
    expect(text()).toContain("2 lines");
    expect(updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "thinking", attempt: 1 }),
      expect.objectContaining({ phase: "tool", toolName: "file_read", toolCount: 1 }),
      expect.objectContaining({ phase: "composing", toolCount: 1 }),
    ]));
    expect(stopped()).toBeGreaterThan(0);
  });

  it("reopens a classic turn after its transport wrapper exhausts retries", async () => {
    let physicalCalls = 0;
    const physical: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      generate: async () => {
        physicalCalls += 1;
        if (physicalCalls <= 2) throw Object.assign(new Error("503 Service Unavailable"), { status: 503 });
        return { content: "recovered" } as never;
      },
    };
    const provider = createRetryingModelProvider(physical, {
      maxRetries: 1,
      baseDelayMs: 0,
      maxDelayMs: 0,
      jitter: "none",
      resendGatewayErrorStatus: true,
      sleep: async () => undefined,
    });
    const { io, text } = makeIo();
    const { activity } = makeActivity();
    let runs = 0;
    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 1,
      retryWindowMs: 1000,
      now: () => 0,
      sleep: async () => undefined,
      run: async () => {
        runs += 1;
        await provider.generate({ messages: [{ role: "user", content: "hi" }] } as never);
        return makeRunOutput({ id: "run-recovered", content: "recovered" });
      },
    });

    expect(result.runError).toBeUndefined();
    expect(result.output?.id).toBe("run-recovered");
    expect(runs).toBe(2);
    expect(physicalCalls).toBe(3);
    expect(text()).toContain("retrying 1 (1.0s left)");
  });

  it("retries a transient failure that printed nothing", async () => {
    const { io, text } = makeIo();
    const { activity, updates } = makeActivity();
    let calls = 0;

    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 1,
      sleep: async () => undefined,
      run: async (hooks: ChatCommandTurnRuntimeHooks) => {
        calls += 1;
        if (calls === 1) throw new Error("provider 500 temporarily unavailable");
        hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "fresh" });
        return makeRunOutput({ id: "run-2", content: "fresh final" });
      },
    });

    expect(calls).toBe(2);
    expect(result.attempt).toBe(2);
    expect(result.output?.id).toBe("run-2");
    expect(result.runError).toBeUndefined();
    expect(result.streamed).toBe("fresh");
    expect(text()).toContain("retrying 1/1");
    expect(updates).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "retrying", attempt: 2 }),
      expect.objectContaining({ phase: "waiting", attempt: 2 }),
    ]));
  });

  it.each([true, false])("never retries a failure after text was printed (json: %s)", async (json) => {
    const { io, text } = makeIo();
    let calls = 0;
    const result = await runChatCommandTurnRuntime({
      io,
      activity: makeActivity().activity,
      controller: new AbortController(),
      json,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 3,
      sleep: async () => undefined,
      run: async (hooks: ChatCommandTurnRuntimeHooks) => {
        calls += 1;
        hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "half an answer" });
        throw new Error("provider 500 temporarily unavailable");
      },
    });
    expect(calls).toBe(1);
    expect(result.attempt).toBe(1);
    expect(result.streamed).toBe("half an answer");
    expect(result.runError).toBeInstanceOf(Error);
    expect(text()).not.toContain("retrying");
  });
  it("does not start another classic attempt after aborting during the retry window wait", async () => {
    const controller = new AbortController();
    const { io } = makeIo();
    const { activity } = makeActivity();
    let calls = 0;
    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller,
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 1,
      retryWindowMs: 1000,
      now: () => 0,
      sleep: async () => {
        if (calls === 2) controller.abort();
      },
      run: async () => {
        calls += 1;
        throw new Error("provider 503 temporarily unavailable");
      },
    });

    expect(calls).toBe(2);
    expect(result.attempt).toBe(2);
    expect(result.runError).toBeInstanceOf(Error);
  });

  it("drops the failed attempt from a legacy record interrupted during retry backoff", async () => {
    const controller = new AbortController();
    const { io } = makeIo();
    const { activity } = makeActivity();
    let calls = 0;
    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller,
      json: true,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 1,
      sleep: async () => {
        controller.abort();
      },
      run: async (hooks: ChatCommandTurnRuntimeHooks) => {
        calls += 1;
        hooks.onModelStreamEvent({ kind: "model.stream.started" });
        hooks.onToolResult({ id: "ran-1", name: "file_read", ok: true, content: { content: "line 1" } });
        throw new Error("provider 503 temporarily unavailable");
      },
    });

    expect(calls).toBe(1);
    expect(result.streamed).toBe("");
    expect(result.completedContent).toBe("");
    expect(result.events).toEqual([]);
    expect(result.toolCalls).toEqual([]);
    expect(result.output).toBeUndefined();
    expect(result.toolResults).toEqual([expect.objectContaining({ id: "ran-1", ok: true })]);
  });

  it.each([
    { mode: "line mode", json: false },
    { mode: "--json", json: true },
  ])("returns only the text the run did not withdraw in $mode", async ({ json }) => {
    const { io, text } = makeIo();
    const controller = new AbortController();
    const turn = async (after: (hooks: ChatCommandTurnRuntimeHooks) => void) =>
      runChatCommandTurnRuntime({
        io,
        activity: makeActivity().activity,
        controller,
        json,
        turnRich: false,
        turnLiveStream: false,
        verboseTools: false,
        maxRetries: 0,
        sleep: async () => undefined,
        run: async (hooks: ChatCommandTurnRuntimeHooks) => {
          hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "first try" });
          hooks.onModelStreamEvent({
            kind: "model.stream.completed",
            response: { content: "first try" },
          });
          hooks.onModelStreamEvent({ kind: "model.stream.retracted" });
          after(hooks);
          throw new Error("the turn ended early");
        },
      });

    expect(await turn(() => undefined)).toMatchObject({
      streamed: "",
      completedContent: "",
      shown: "first try",
    });
    const next = await turn((hooks) => {
      hooks.onModelStreamEvent({ kind: "model.stream.delta", content: "second try" });
      controller.abort();
    });
    expect(next).toMatchObject({ streamed: "second try", shown: "first trysecond try" });
    expect(text()).toBe(json ? "" : "first tryfirst trysecond try");
  });

  it.each([
    { mode: "line mode", json: false },
    { mode: "--json", json: true },
  ])("keeps the text of an earlier call when a later one is withdrawn in $mode", async ({ json }) => {
    const { io } = makeIo();
    const turn = async (finish: () => RunOutput) =>
      runChatCommandTurnRuntime({
        io,
        activity: makeActivity().activity,
        controller: new AbortController(),
        json,
        turnRich: false,
        turnLiveStream: false,
        verboseTools: false,
        maxRetries: 0,
        sleep: async () => undefined,
        run: async (hooks: ChatCommandTurnRuntimeHooks) => {
          for (const [call, content] of ["The bug is in line 10. ", "All done."].entries()) {
            const context = { runId: "run-1", turn: call };
            hooks.onModelStreamEvent({ kind: "model.stream.started" }, context);
            hooks.onModelStreamEvent({ kind: "model.stream.delta", content }, context);
            hooks.onModelStreamEvent(
              { kind: "model.stream.completed", response: { content } },
              context,
            );
          }
          hooks.onModelStreamEvent({ kind: "model.stream.retracted" }, { runId: "run-1", turn: 1 });
          return finish();
        },
      });

    const failed = await turn(() => {
      throw new Error("the turn ended early");
    });
    expect(failed).toMatchObject({
      streamed: "The bug is in line 10. ",
      completedContent: "The bug is in line 10. ",
      shown: "The bug is in line 10. All done.",
    });
    // The accepted reply of a finished turn can be in the output alone; the earlier text is not it.
    const finished = await turn(() => makeRunOutput({ content: "Fixed." }));
    expect(finished).toMatchObject({ streamed: "The bug is in line 10. ", completedContent: "" });
  });

  it("does not reopen the window after a streamed tool call", async () => {
    const { io } = makeIo();
    const { activity } = makeActivity();
    let calls = 0;
    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 1,
      retryWindowMs: 1000,
      sleep: async () => undefined,
      run: async (hooks: ChatCommandTurnRuntimeHooks) => {
        calls += 1;
        if (calls === 2) {
          hooks.onModelStreamEvent({
            kind: "model.stream.tool_call",
            toolCall: { id: "call-1", name: "file_read", arguments: { path: "README.md" } },
          });
        }
        throw new Error("provider 503 temporarily unavailable");
      },
    });

    expect(calls).toBe(2);
    expect(result.runError).toBeInstanceOf(Error);
    expect(result.runError).toHaveProperty("message", "provider 503 temporarily unavailable");
  });

  it("continues a no-output CLI turn in the opt-in window after its normal budget", async () => {
    const { io, text } = makeIo();
    const { activity } = makeActivity();
    let calls = 0;
    let clock = 0;
    const result = await runChatCommandTurnRuntime({
      io,
      activity,
      controller: new AbortController(),
      json: false,
      turnRich: false,
      turnLiveStream: false,
      verboseTools: false,
      maxRetries: 1,
      retryWindowMs: 1200,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      run: async () => {
        calls += 1;
        if (calls < 3) throw new Error("provider 503 temporarily unavailable");
        return makeRunOutput({ id: "run-window", content: "recovered" });
      },
    });

    expect(result.runError).toBeUndefined();
    expect(result.output?.id).toBe("run-window");
    expect(calls).toBe(3);
    expect(text()).toContain("retrying 2 (1.2s left)");
  });
});
