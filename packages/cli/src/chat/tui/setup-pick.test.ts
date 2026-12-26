import { expect, it } from "vitest";
import { withAskedModels } from "./setup-pick.js";

it("the model step lists the model that was asked for in place of the default", () => {
  const openai = { vendor: "openai", label: "OpenAI", defaultModel: "openai-default", configured: true };
  expect(withAskedModels([{ ...openai, asked: { provider: true, model: "gpt-4o" } }, openai]).map(({ defaultModel }) => defaultModel)).toEqual(["gpt-4o", "openai-default"]);
});
