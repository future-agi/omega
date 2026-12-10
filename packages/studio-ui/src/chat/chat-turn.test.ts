// A chat turn's run input in the story (one build): its message, never its fields or its place in the chat.
import { describe, expect, it } from "vitest";
import { inputSummary, nameWords } from "../input/composer-shape.js";
import { chatTurnMessage } from "./chat-turn.js";

const turn = { message: "Hello there", history: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }], chat: { turn: "chat_turn_1", after: null } };

describe("chatTurnMessage", () => {
  it("reads a chat turn's input as its message", () => {
    expect(chatTurnMessage(turn)).toBe("Hello there");
    expect(chatTurnMessage({ ...turn, chat: { turn: "chat_turn_2", after: "run_1" } })).toBe("Hello there");
  });

  it("leaves every other input alone", () => {
    expect(chatTurnMessage("Hello there")).toBeUndefined();
    expect(chatTurnMessage({ message: "Hello there" })).toBeUndefined();
    expect(chatTurnMessage({ ...turn, chat: { turn: "", after: null } })).toBeUndefined();
    expect(chatTurnMessage({ ...turn, history: "none" })).toBeUndefined();
    expect(chatTurnMessage([turn])).toBeUndefined();
  });

  it("makes the story's turn line and the conversation's name the message, with no chat id in them", () => {
    expect(inputSummary(turn)).toEqual({ kind: "text", text: "Hello there" });
    expect(nameWords(turn)).toBe("Hello there");
    expect(JSON.stringify(inputSummary({ ...turn, chat: { turn: "chat_turn_9", after: "run_8" } }))).not.toMatch(/chat_turn|run_8/);
  });
});
