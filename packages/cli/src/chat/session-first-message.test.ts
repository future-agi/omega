import { describe, expect, it } from "vitest";
import { attachmentHistoryText, imageAttachmentHistoryText } from "./image-input.js";
import {
  chatSessionFirstMessage,
  chatSessionLastMessage,
  chatSessionWasCutOff,
  namesNothing,
} from "./session-first-message.js";
import { TURN_LOST, TURN_STOPPED } from "./turn-work-done.js";

const asked = (...texts: string[]) =>
  texts.flatMap((content) => [
    { role: "user", content },
    { role: "assistant", content: "Done." },
  ]);

it("passes over a greeting, first and last", () => {
  const said = ["Hello!", "make a quiz page", "thanks", "hello omega"].map((content) => ({
    role: "user",
    content,
  }));
  expect(chatSessionFirstMessage(said)).toBe("make a quiz page");
  expect(chatSessionLastMessage(said)).toBe("make a quiz page");
  expect(chatSessionLastMessage([{ role: "user", content: "hi" }])).toBe("hi");
  expect(namesNothing("hello world program, please")).toBe(false);
});

describe("what a chat is called by", () => {
  it("is the first and the last thing that was asked", () => {
    const evening = asked("create me a game like gta", "now a website", "now a\n quiz page");
    expect(chatSessionFirstMessage(evening)).toBe("create me a game like gta");
    expect(chatSessionLastMessage(evening)).toBe("now a quiz page");
    expect(chatSessionLastMessage(asked("one thing"))).toBe("one thing");
  });

  it("is never a word that says nothing, unless there is no other", () => {
    const quiz = asked("go on", "finish the quiz", "yes", "go on please", "thanks!");
    expect(chatSessionFirstMessage(quiz)).toBe("finish the quiz");
    expect(chatSessionLastMessage(quiz)).toBe("finish the quiz");
    expect(chatSessionFirstMessage(asked("go on"))).toBe("go on");
    expect(chatSessionLastMessage(asked("go on", "yes"))).toBe("yes");
    for (const text of [
      "go on with the quiz",
      "continue the login page",
      "next to the button there is a gap",
    ])
      expect(namesNothing(text)).toBe(false);
  });

  it("is never the mark that stands for a picture", () => {
    const picture = attachmentHistoryText("", 1);
    expect(chatSessionFirstMessage(asked(picture))).toBeUndefined();
    expect(chatSessionLastMessage(asked(picture))).toBeUndefined();
    expect(chatSessionFirstMessage(asked(picture, "make it blue"))).toBe("make it blue");
    for (const mark of [
      attachmentHistoryText("what is this", 2, 1),
      imageAttachmentHistoryText("what is this", 1),
    ])
      expect(chatSessionLastMessage(asked(mark))).toBe("what is this");
    expect(chatSessionWasCutOff([{ role: "user", content: picture }])).toBe(true);
  });

  it("was cut off when Omega was closed in the middle, not when the person stopped it", () => {
    const before = asked("a game");
    const quiz = { role: "user", content: "a quiz page" };
    const ended = (content: string) => [...before, quiz, { role: "assistant", content }];
    expect(chatSessionWasCutOff([...before, quiz])).toBe(true);
    expect(chatSessionWasCutOff(ended(`I begin.\n\n${TURN_LOST}`))).toBe(true);
    expect(chatSessionWasCutOff(ended(TURN_STOPPED))).toBe(false);
    expect(chatSessionWasCutOff(ended("Done."))).toBe(false);
    for (const none of [undefined, [], before]) expect(chatSessionWasCutOff(none)).toBe(false);
  });

  it("is nothing for a chat without a message", () => {
    for (const none of [
      undefined,
      "text",
      [],
      [null, 1, { role: "assistant", content: "Hello" }],
    ]) {
      expect(chatSessionFirstMessage(none)).toBeUndefined();
      expect(chatSessionLastMessage(none)).toBeUndefined();
    }
  });
});
