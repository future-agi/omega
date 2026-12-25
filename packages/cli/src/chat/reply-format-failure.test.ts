import { describe, expect, it } from "vitest";
import type { ModelStreamEvent } from "@omega/core";
import { classifiedTurnFailureHeadline, decorateTurnError } from "./auth-error-hint.js";
import { runChatCommandTurnRuntime } from "../chat-command/run-turn.js";
import { holdAnswer } from "./held-answer.js";
import { renderFailedTurnOutput } from "./turn-output.js";
import {
  createReplaceableStreamDraft,
  SCHEMA_FAILURE_REASON,
} from "./tui/live-controller-stream-draft.js";

const MESSAGE =
  "Claude's reply did not match the format it was asked for (anthropic:claude-opus-5-6, schema_enforcement_failed). Nothing in that reply was used and no tool in it ran. Try again.";
const io = (terminal = false): { out: string; err: string; io: never } => {
  const box = { out: "", err: "" } as { out: string; err: string; io: never };
  box.io = {
    isTty: terminal,
    stdout: {
      write: (text: string) => {
        box.out += text;
        return true;
      },
    },
    stderr: {
      write: (text: string) => {
        box.err += text;
        return true;
      },
    },
  } as never;
  return box;
};

describe("a Claude reply that missed its required format", () => {
  it("is named in the full screen, with what to do", () => {
    const lines = decorateTurnError(MESSAGE).split("\n");
    expect(lines).toEqual([
      "Message failed: Claude's reply did not match the required format, so nothing in it was used.",
      "Fix: send the message again.",
      "Details withheld.",
    ]);
    expect(classifiedTurnFailureHeadline(lines[0]!)).toBe(lines[0]);
    expect(
      decorateTurnError(MESSAGE.replace("Try again.", "check what it did before you try again.")),
    ).toContain(
      "\nFix: a tool that runs at the provider already ran; check what it did, then send the message again.\n",
    );
  });

  it("is named in line mode", () => {
    const box = io(true);
    renderFailedTurnOutput({
      io: box.io,
      turn: 1,
      line: "hi",
      message: MESSAGE,
      json: false,
    } as never);
    expect(box.out.replace(/\s+/gu, " ")).toContain(
      "Turn failed. Claude's reply did not match the required format, so nothing in it was used.",
    );
  });

  it("leaves a script's stdout as in 1.9.0 and is named on stderr", () => {
    const box = io();
    renderFailedTurnOutput({
      io: box.io,
      turn: 1,
      line: "hi",
      message: MESSAGE,
      json: false,
    } as never);
    expect(box.out).toMatch(/^\n {2}Turn failed\.\n {2}Use \S/u);
    expect(box.out).not.toContain("format");
    expect(box.err).toBe(
      "  Claude's reply did not match the required format, so nothing in it was used.\n",
    );
  });

  it.each([true, false])(
    "keeps none of its text in line mode, and says on stderr that it asks again (resend: %s)",
    async (again) => {
      const box = io();
      let errors = "";
      (box.io as { stderr: unknown }).stderr = {
        write: (text: string) => {
          errors += text;
          return true;
        },
      };
      const result = await runChatCommandTurnRuntime({
        io: box.io,
        controller: new AbortController(),
        json: false,
        maxRetries: 0,
        activity: { set: () => {}, stop: () => {} },
        turnRich: false,
        turnLiveStream: false,
        run: async (hooks: {
          onModelStreamEvent: (event: ModelStreamEvent, context: object) => void;
          onTraceEvent: (event: object) => void;
        }) => {
          let turn = 0;
          for (const event of [
            { kind: "model.stream.started" },
            { kind: "model.stream.delta", content: "Looking. " },
            { kind: "model.stream.started" },
            { kind: "model.stream.delta", content: "Half an ans" },
            {
              kind: "model.stream.retracted",
              metadata: { reason: SCHEMA_FAILURE_REASON, ...(again ? { retry: 1 } : {}) },
            },
          ]) {
            if (event.kind === "model.stream.started") {
              turn += 1;
              hooks.onTraceEvent({ kind: "model.requested", data: {} });
            }
            hooks.onModelStreamEvent(event as ModelStreamEvent, { runId: "run", turn });
          }
          throw new Error(MESSAGE);
        },
      } as never);
      expect(result.streamed).toBe("Looking. ");
      expect(errors.includes("is asked for again")).toBe(again);
      expect(box.out).not.toContain("format");
    },
  );

  it("takes nothing with it that an earlier call wrote, also when the answer was held back", () => {
    const box = io();
    const held = holdAnswer(box.io);
    const write = (text: string) => {
      held.hold();
      held.io.stdout!.write(text);
    };
    held.asked();
    write("Part1. ");
    held.asked();
    write("half");
    held.drop();
    write("again half");
    held.drop();
    held.settle();
    expect(box.out).toBe("Part1. ");
    held.asked();
    write("Part2. ");
    held.asked();
    held.pass();
    write("half");
    held.drop();
    held.settle();
    expect(box.out).toBe("Part1. Part2. ");
  });

  it("is not printed later when the answer was held back", () => {
    const box = io();
    const held = holdAnswer(box.io);
    held.hold();
    held.io.stdout!.write("half");
    expect(held.drop()).toBe(true);
    held.settle();
    expect(box.out).toBe("");
  });

  it("leaves the live region", () => {
    const draft = createReplaceableStreamDraft();
    draft.noteDelta(1, 5, true);
    expect(draft.withdraw(SCHEMA_FAILURE_REASON, 20, 0)).toEqual({ keepLength: 5, painted: true });
  });
});
