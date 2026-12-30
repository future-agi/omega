/** What the person typed goes to the run as `typedInput` only when it was typed and the turn holds it. */
import { expect, it } from "vitest";
import { typedInputOption } from "./typed-input.js";

it("names the typed line that the turn holds, also in a text part", () => {
  expect(typedInputOption("Known facts:\n- x\n\nwhat do I drive?", "what do I drive?")).toEqual({
    typedInput: "what do I drive?",
  });
  expect(typedInputOption([{ type: "text", text: "facts\n\nhello" }], "hello")).toEqual({
    typedInput: "hello",
  });
});

it("names nothing when nothing was typed, or the turn asks with words of its own", () => {
  expect(typedInputOption("facts", "  ")).toEqual({});
  expect(typedInputOption("Your last reply was rejected: ...", "what do I drive?")).toEqual({});
});
