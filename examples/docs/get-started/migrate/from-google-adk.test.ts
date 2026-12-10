// Google ADK's SequentialAgent, ParallelAgent and LoopAgent, ported: a team, two lookups in one
// superstep joined by a reducer, and a loop edge that ends when the reviewer answers "pass". Every
// model call is answered from what the model was shown, in the vendor's wire format. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay, type ModelRequestView } from "@omega/core/testing";

const MODEL = "google:gemini-3.5-flash";
const REPORT = "Order 1042 is valid and totals 12 EUR.";
const PLAN = "Take the 09:40 flight and stay two nights at Casa Azul.";

function reply(view: ModelRequestView): { text: string } {
  const user = lastUserText(view);
  if (view.system.includes("Check the order")) return { text: "valid" };
  if (view.system.includes("Work out the order total")) return { text: "12 EUR" };
  if (view.system.includes("Report the result")) return { text: REPORT };
  if (view.system.includes("Plan the trip")) return { text: PLAN };
  if (view.system.includes("Write a tagline")) {
    return { text: /shorter/i.test(user) ? "Draft 2: Notes that find you." : "Draft 1: The notebook that remembers everything for you." };
  }
  if (view.system.includes("Review the tagline")) return { text: user.includes("Draft 2") ? "pass" : "Make it shorter." };
  throw new Error(`no reply for system prompt: ${view.system.slice(0, 80)}`);
}

test("ADK sequential, parallel and loop patterns run keyless and produce the documented outputs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  process.env.GEMINI_API_KEY = "placeholder-key";
  t.after(() => {
    delete process.env.GEMINI_API_KEY;
  });
  const { main } = await import("./from-google-adk.ts");
  const { result, requests } = await withRoutedReplay(MODEL, reply, main);
  const { sequential, parallel, loop } = result;

  // SequentialAgent -> defineTeam: each agent runs after the one before it and is shown its answer.
  assert.equal(sequential.status, "succeeded");
  assert.deepEqual(sequential.steps.map((step) => step.nodeId), [
    "input", "agent_1_validator", "agent_2_processor", "agent_3_reporter", "final"
  ]);
  assert.equal(sequential.output, REPORT);
  const processor = requests.find((request) => request.view.system.includes("Work out the order total"));
  assert.ok(processor && lastUserText(processor.view).includes("Validator answered:\nvalid"), "the processor reads the validator's answer");

  // ParallelAgent -> two branches in one superstep, then a join that appends their findings in edge order.
  assert.equal(parallel.status, "succeeded");
  const superstep = Object.fromEntries(parallel.steps.map((step) => [step.nodeId, step.superstep]));
  assert.equal(superstep.flights, superstep.hotels);
  assert.equal(superstep.gather, superstep.flights! + 1);
  const gather = parallel.steps.find((step) => step.nodeId === "gather");
  assert.deepEqual(gather?.input, { content: ["Flight to Lisbon: 09:40", "Hotel in Lisbon: Casa Azul, 2 nights"] });
  assert.equal(parallel.output, PLAN);

  // LoopAgent -> a loop edge: draft and review run again until the review says "pass", at most 5 passes.
  assert.equal(loop.status, "succeeded");
  assert.deepEqual(loop.steps.map((step) => step.nodeId), ["brief", "draft", "review", "draft", "review", "final"]);
  assert.deepEqual(loop.output, { draft: "Draft 2: Notes that find you.", verdict: "pass" });
  assert.equal(loop.stopReason?.message, 'Finished: loop "refine" exit condition met at pass 2');

  assert.equal(requests.length, 8, "three team agents, one synthesizer, two drafts and two reviews");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["sequential: [input] [agent_1_validator] [agent_2_processor] [agent_3_reporter] [final]"],
    [`sequential output: ${JSON.stringify(REPORT)}`],
    ["parallel: [input] [flights, hotels] [gather] [synthesize] [final]"],
    [`parallel output: ${JSON.stringify(PLAN)}`],
    ["loop: [brief] [draft] [review] [draft] [review] [final]"],
    ['loop output: {"draft":"Draft 2: Notes that find you.","verdict":"pass"}']
  ]);
});
