import type { ModelStreamEvent } from "@omega/core";
import { describe, expect, it } from "vitest";
import { ChatTurnText, type TurnTextSource } from "./turn-text.js";

const started: ModelStreamEvent = { kind: "model.stream.started" };
const retracted: ModelStreamEvent = { kind: "model.stream.retracted" };

/** One whole reply, as a provider streams it. */
function reply(turnText: ChatTurnText, text: string, source?: TurnTextSource): void {
  turnText.observe(started, "", source);
  turnText.observe({ kind: "model.stream.delta", content: text }, text, source);
  turnText.observe({ kind: "model.stream.completed", response: { content: text } }, text, source);
}

describe("ChatTurnText", () => {
  it.each([
    { by: "its turn", first: { runId: "run", turn: 0 }, second: { runId: "run", turn: 1 } },
    { by: "its start", first: undefined, second: undefined },
  ])("withdraws only the current call, told by $by", ({ first, second }) => {
    const turnText = new ChatTurnText();
    reply(turnText, "Kept. ", first);
    reply(turnText, "Withdrawn.", second);
    expect(turnText).toMatchObject({ streamed: "Kept. Withdrawn.", completed: "Withdrawn." });
    turnText.observe(retracted, "", second);
    expect(turnText).toMatchObject({ streamed: "Kept. ", completed: "Kept. ", answer: "" });
    reply(turnText, "Again.", second);
    expect(turnText).toMatchObject({
      streamed: "Kept. Again.",
      completed: "Again.",
      answer: "Again.",
    });
  });

  it("keeps the earlier call when a held call is withdrawn before any of its text came", () => {
    const turnText = new ChatTurnText();
    reply(turnText, "Kept. ", { runId: "run", turn: 0 });
    turnText.observe(retracted, "", { runId: "run", turn: 1 });
    expect(turnText).toMatchObject({ streamed: "Kept. ", completed: "Kept. ", answer: "" });
  });

  it("withdraws a cut attempt together with nothing but its own text", () => {
    const turnText = new ChatTurnText();
    const source = { runId: "run", turn: 1 };
    reply(turnText, "Kept. ", { runId: "run", turn: 0 });
    turnText.observe(started, "", source);
    turnText.observe({ kind: "model.stream.delta", content: "Half a" }, "Half a", source);
    turnText.observe(retracted, "", source);
    turnText.observe({ kind: "model.stream.delta", content: "Whole." }, "Whole.", source);
    expect(turnText.streamed).toBe("Kept. Whole.");
  });

  it("withdraws one nested agent's text from between the text of others", () => {
    const turnText = new ChatTurnText();
    const say = (text: string, ns: readonly string[]) =>
      turnText.observe({ kind: "model.stream.delta", content: text }, text, {
        runId: "run",
        turn: 0,
        ns,
      });
    say("a1 ", ["member:a"]);
    say("b1 ", ["member:b"]);
    say("a2 ", ["member:a"]);
    say("b2 ", ["member:b"]);
    turnText.observe(retracted, "", { runId: "run", turn: 0, ns: ["member:a"] });
    expect(turnText.streamed).toBe("b1 b2 ");
  });

  it("keeps the longest part of an answer that broke off each time, and drops the parts once a whole one came", () => {
    const source = { runId: "run", turn: 1 };
    const cutTwice = (): ChatTurnText => {
      const turnText = new ChatTurnText();
      reply(turnText, "Kept. ", { runId: "run", turn: 0 });
      for (const part of ["The longer part", "Short"]) {
        turnText.observe({ kind: "model.stream.delta", content: part }, part, source);
        turnText.observe(retracted, "", source, true);
      }
      return turnText;
    };
    const failed = cutTwice();
    expect(failed.streamed).toBe("Kept. ");
    failed.observe({ kind: "model.stream.delta", content: "Last" }, "Last", source);
    expect(failed.restoreCutParts()).toBe(true);
    expect(failed.streamed).toBe("Kept. The longer part");
    const answered = cutTwice();
    reply(answered, "Whole.", source);
    expect(answered.restoreCutParts()).toBe(false);
    expect(answered).toMatchObject({ streamed: "Kept. Whole.", answer: "Whole." });
  });
});
