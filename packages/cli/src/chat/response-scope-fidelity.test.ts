import { describe, expect, it } from "vitest";
import {
  responseScopeFidelityGate,
  responseScopeFidelityRevisionInstruction,
} from "./response-scope-fidelity.js";

describe("response-scope fidelity", () => {
  it("detects a complete decoded message narrowed to a contained terminal fragment", () => {
    const task = [
      "This message is encrypted in a substitution cipher.",
      "Can you tell me what it says?",
    ].join(" ");
    const response = [
      "Applying the shift gives: “Meet beside the old fountain at noon.”",
      "",
      "FINAL ANSWER: old fountain",
    ].join("\n");

    expect(responseScopeFidelityGate(task, response)).toEqual({
      mismatch: true,
      transformedUtterance: "Meet beside the old fountain at noon.",
      terminalAnswer: "old fountain",
    });
  });

  it("recognizes a quoted result introduced by an explicit transformation operation", () => {
    const task = [
      "This is a secret message encrypted in a rotation cipher.",
      "Can you tell me what it says?",
    ].join(" ");
    const response = [
      "Applying a rotation shift of 10 letters backward: “Meet beside the old fountain at noon.”",
      "The meeting location is the old fountain.",
      "FINAL ANSWER: old fountain",
    ].join("\n");

    expect(responseScopeFidelityGate(task, response)).toEqual({
      mismatch: true,
      transformedUtterance: "Meet beside the old fountain at noon.",
      terminalAnswer: "old fountain",
    });
  });

  it("allows intervening words in a transformation-result clause", () => {
    const task = "This message is encrypted. Can you tell me what it says?";
    const response = [
      "A rotation shift decrypts it to: “Meet beside the old fountain at noon.”",
      "FINAL ANSWER: old fountain",
    ].join("\n");
    expect(responseScopeFidelityGate(task, response).mismatch).toBe(true);
  });

  it("does not trigger when the terminal answer preserves the complete utterance", () => {
    const task = "Decode this complete message and tell me what it says.";
    const response = [
      "The plaintext reads: \"Meet beside the old fountain at noon.\"",
      "FINAL ANSWER: Meet beside the old fountain at noon.",
    ].join("\n");
    expect(responseScopeFidelityGate(task, response)).toEqual({ mismatch: false });
  });

  it("does not widen an entity answer or infer an utterance absent from the response", () => {
    expect(responseScopeFidelityGate(
      "Translate the passage, then name the city where its author was born.",
      "The passage mentions Paris.\nFINAL ANSWER: Paris",
    )).toEqual({ mismatch: false });
    expect(responseScopeFidelityGate(
      "Which city is hidden in this cipher?",
      "The decoded city is Paris.\nFINAL ANSWER: Paris",
    )).toEqual({ mismatch: false });
    expect(responseScopeFidelityGate(
      "Decode this complete message.",
      "FINAL ANSWER: Meet beside the old fountain at noon.",
    )).toEqual({ mismatch: false });
    expect(responseScopeFidelityGate(
      "Decode this complete message, preserving the supplied text first.",
      "The encoded input is: \"Qnuux fxaum.\"\nFINAL ANSWER: fountain",
    )).toEqual({ mismatch: false });
    expect(responseScopeFidelityGate(
      "Decode this complete message: \"Qnuux fxaum ngd hxdwcrpw.\"",
      [
        "Decrypting the supplied input reads: \"Qnuux fxaum ngd hxdwcrpw.\"",
        "FINAL ANSWER: hxdwcrpw",
      ].join("\n"),
    )).toEqual({ mismatch: false });
  });

  it("requires a tools-off replacement response that preserves explicit scope", () => {
    const instruction = responseScopeFidelityRevisionInstruction();
    expect(instruction).toContain("Do NOT call tools");
    expect(instruction).toContain("complete replacement response");
    expect(instruction).toContain("entire utterance");
  });
});
