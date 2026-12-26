import { expect, it } from "vitest";
import { modelName } from "./model-name.js";

it.each([
  ["claude-opus-5-6", "Opus 5.6"],
  ["opus-5-6", "Opus 5.6"],
  ["claude-sonnet-5", "Sonnet 5"],
  ["claude-haiku-4-5", "Haiku 4.5"],
  ["gpt-6.3-astra", "GPT 6.3 Astra"],
  ["gpt-5.5", "GPT 5.5"],
  ["gemini-3.5-flash", "Gemini 3.5 Flash"],
])("%s is %s", (id, name) => {
  expect(modelName(id)).toBe(name);
});

it.each([
  "claude-opus-4-20250514",
  "gpt-4o-mini",
  "qwen2.5:3b",
  "sim-model",
  "o3",
  "claude-3-5-sonnet-20241022",
  "gpt-5.5-2026-01-02",
  "",
])("%s stays as it is", (id) => {
  expect(modelName(id)).toBe(id);
});
