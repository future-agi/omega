import { expect, it } from "vitest";
import { wantsAnotherModel } from "./model-wish.js";

it.each([
  "I want to use another model",
  "i want to use a different model.",
  "I'd like to use another model please",
  "I’d like to try another model",
  "can i use another model?",
  "Can I change the model?",
  "how do I change the model",
  "how can i switch models?",
  "switch model",
  "switch to another model",
  "change model",
  "please change the model",
  "use another model",
  "pick a model",
  "choose a different AI model for this chat",
  "another model please",
  "I want another model",
  "show me the models",
  "list models",
  "which models can I use?",
  "what models are there",
])("%s asks for the list of models", (words) => {
  expect(wantsAnotherModel(words)).toBe(true);
});

it.each([
  "add another model to the schema",
  "use the model",
  "take this model",
  "take the big model",
  "open the model",
  "use another model for the tests in shop.py",
  "change the User model",
  "change the model in train.py",
  "train another model",
  "i want to use another model class",
  "what model are you?",
  "which model is this",
  "is this model good?",
  "the model does not fit",
  "model",
  "show me the models folder",
  "switch the model off",
  "I want to use another model\nand then fix the login",
])("%s is a message", (words) => {
  expect(wantsAnotherModel(words)).toBe(false);
});

it("a long text is read quickly", () => {
  const began = performance.now();
  expect(wantsAnotherModel("please ".repeat(100_000))).toBe(false);
  expect(wantsAnotherModel(`${"ok, ".repeat(24)}x`)).toBe(false);
  expect(performance.now() - began).toBeLessThan(200);
});
