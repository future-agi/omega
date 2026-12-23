import { describe, expect, it } from "vitest";
import type { ModelStreamEvent } from "@omega/core";
import { classifiedTurnFailureHeadline, decorateTurnError } from "./auth-error-hint.js";
import { handleStreamRender } from "./stream-records.js";
import { renderFailedTurnOutput } from "./turn-output.js";
import { createReplaceableStreamDraft, SCHEMA_FAILURE_REASON } from "./tui/live-controller-stream-draft.js";

const MESSAGE = "Claude's reply did not match the format it was asked for (anthropic:claude-opus-5-6, schema_enforcement_failed). Nothing in that reply was used and no tool in it ran. Try again.";
const io = (): { out: string; io: never } => {
  const box = { out: "" } as { out: string; io: never };
  box.io = { stdout: { write: (text: string) => { box.out += text; return true; } }, stderr: { write: () => true } } as never;
  return box;
};

describe("a Claude reply that missed its required format", () => {
  it("is named in the full screen, with what to do", () => {
    const lines = decorateTurnError(MESSAGE).split("\n");
    expect(lines).toEqual(["Message failed: Claude's reply did not match the required format, so nothing in it was used.", "Fix: send the message again.", "Details withheld."]);
    expect(classifiedTurnFailureHeadline(lines[0]!)).toBe(lines[0]);
  });

  it("is named in line mode", () => {
    const box = io();
    renderFailedTurnOutput({ io: box.io, turn: 1, line: "hi", message: MESSAGE, json: false } as never);
    expect(box.out.replace(/\s+/gu, " ")).toContain("Turn failed. Claude's reply did not match the required format, so nothing in it was used.");
  });

  it("says in line mode that the text above is not used when it asks again, and leaves the last word to the failed turn", () => {
    const render = (extra: object): string => {
      const box = io();
      handleStreamRender({ kind: "model.stream.retracted", metadata: { reason: SCHEMA_FAILURE_REASON, ...extra } } as ModelStreamEvent, box.io, () => {});
      return box.out;
    };
    expect(render({ retry: 1 })).toContain("nothing in it is used. Asking again.");
    expect(render({})).toBe("");
  });

  it("leaves the live region", () => {
    const draft = createReplaceableStreamDraft();
    draft.noteDelta(1, 5, true);
    expect(draft.withdraw(SCHEMA_FAILURE_REASON, 20, 0)).toEqual({ keepLength: 5, painted: true });
  });
});
