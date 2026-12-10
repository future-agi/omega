// The chat-and-voice example, keyless: the candidate and the judge are recorded replies served in
// the vendor's wire format; the fitness, breeding, persistent mind and voice recall are real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./chat-voice-output.ts";
import { MODEL, responder } from "./chat-voice-replies.ts";
import { main } from "./chat-voice.ts";

export const EXPECTED = [
  "chat best fitness by generation: 0.09 -> 0.53 -> 0.98",
  "chat best: [trait:concise, trait:cite-tools] fitness 0.985",
  "published to the mind: trait:cite-tools, trait:concise",
  "voice may adopt: trait:concise",
  "voice adopted: trait:concise; seed fitness 1.00"
];

test("the chat population breeds toward both traits and voice adopts the one that applies to speech", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result.chat.population.offspringByGeneration.map((g) => g.length), [1, 2]);
  const judged = requests.filter((r) => r.view.system.startsWith("You are a strict, fair chat-quality judge"));
  assert.ok(judged.every((r) => /RUBRIC: /.test(lastUserText(r.view))), "the judge is shown the rubric");
  const candidates = requests.filter((r) => r.view.system.startsWith("You are a support assistant."));
  assert.ok(candidates.every((r) => r.view.tools.includes("lookup_order")), "the genome's tools are offered");
  assert.deepEqual(result.voice.population.best?.genome, ["trait:concise"]);
});

test("a trait changes what the candidate is told, not just a label", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const concise = requests.filter((r) => r.view.system.includes("Be concise: prefer the shortest reply"));
  assert.ok(concise.length > 0, "trait:concise adds a directive to the instructions");
});

test("only the model string changes on another provider", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withRoutedReplay(MODELS.anthropic, responder(), () => main(MODELS.anthropic));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
