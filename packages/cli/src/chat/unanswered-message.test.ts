import type { Message } from "@omega/core";
import { describe, expect, it } from "vitest";
import { COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import { modelHistory } from "./model-history.js";
import { FAILED_TURN_NOTE } from "./session-controls.js";
import { frameSocietySteer, frameTurnSteer } from "./steer-delivery.js";
import { UNANSWERED_MESSAGE_NOTE, withUnansweredNotes } from "./unanswered-message.js";

const asks = (content: string): Message => ({ role: "user", content });
const answers = (content = "done"): Message => ({ role: "assistant", content });
const noted = (content: string): Message => asks(`${content}\n\n${UNANSWERED_MESSAGE_NOTE}`);

describe("the note behind a message without an answer", () => {
  it("leaves a conversation alone in which every message has an answer", () => {
    const history: Message[] = [
      {
        role: "user",
        content: `${COMPACT_SUMMARY_HEADER}\nearlier turns`,
        metadata: { omegaCompactedTurns: 2 },
      },
      asks("first"),
      answers(),
      asks("typed while the first ran"),
      answers(),
      asks("a question"),
      asks(frameTurnSteer("use the other file")),
      asks(frameSocietySteer("tester", "be quick")),
      answers("half an ans"),
      {
        role: "system",
        content:
          "[the assistant reply above was cut off — the user interrupted the turn before it finished]",
      },
      asks("a turn that failed"),
      answers(FAILED_TURN_NOTE),
    ];
    const sent = withUnansweredNotes(history);
    expect(sent).toHaveLength(history.length);
    sent.forEach((message, index) => expect(message).toBe(history[index]));
  });

  it("marks each message without an answer, in the middle and at the end, and changes no row of the history", () => {
    const history = [
      asks("hello"),
      answers(),
      asks("remove the old logs"),
      asks("and the old caches"),
      asks("time?"),
      answers(),
      asks("stop me"),
    ];
    const before = JSON.stringify(history);
    expect(modelHistory(history)).toEqual([
      asks("hello"),
      answers(),
      noted("remove the old logs"),
      noted("and the old caches"),
      asks("time?"),
      answers(),
      noted("stop me"),
    ]);
    expect(JSON.stringify(history)).toBe(before);
  });

  it("marks what was sent into a stopped turn together with its question", () => {
    const steer = frameTurnSteer("the new ones too");
    expect(
      withUnansweredNotes([asks("remove the old logs"), asks(steer), asks("time?"), answers()]),
    ).toEqual([noted("remove the old logs"), noted(steer), asks("time?"), answers()]);
  });

  it("does not take a row without text for an answer", () => {
    expect(
      withUnansweredNotes([asks("remove the old logs"), answers("\n"), asks("time?")]),
    ).toEqual([noted("remove the old logs"), answers("\n"), noted("time?")]);
  });

  it("adds a text part to a message with an image", () => {
    const image = { type: "image", image: "data:image/png;base64,AA==" } as unknown as Exclude<
      Message["content"],
      string
    >[number];
    expect(withUnansweredNotes([{ role: "user", content: [image] }])).toEqual([
      { role: "user", content: [image, { type: "text", text: UNANSWERED_MESSAGE_NOTE }] },
    ]);
  });
});
