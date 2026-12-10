// Before (Google ADK for TypeScript): SequentialAgent, ParallelAgent and LoopAgent, for "Port a
// working agent" on docs/public-docs/get-started/migrate/from-google-adk.md. Written for that page
// after ADK's own conceptual examples, not copied. Not run by Omega's CI and not type-checked
// (tsconfig excludes before/).
// API checked on 2026-11-20 against https://adk.dev/agents/multi-agents/,
// https://github.com/google/adk-docs/blob/main/docs/workflows/patterns.md and
// https://adk.dev/agents/workflow-agents/loop-agents/

import { FunctionTool, LlmAgent, LoopAgent, ParallelAgent, SequentialAgent } from "@google/adk";
import { z } from "zod";

const model = "gemini-2.5-flash";

// SequentialAgent: each agent writes its answer to session state under its outputKey.
const validator = new LlmAgent({ name: "Validator", model, instruction: "Check the order. Reply valid or invalid.", outputKey: "validation_status" });
const processor = new LlmAgent({ name: "Processor", model, instruction: "Work out the order total if {validation_status} is valid.", outputKey: "result" });
const reporter = new LlmAgent({ name: "Reporter", model, instruction: "Report the result from {result} in one sentence." });

export const dataPipeline = new SequentialAgent({ name: "DataPipeline", subAgents: [validator, processor, reporter] });

// ParallelAgent: both fetchers run at once; a later agent reads both state keys.
const flights = new LlmAgent({ name: "FlightFetcher", model, instruction: "Find flights to the city.", outputKey: "flights" });
const hotels = new LlmAgent({ name: "HotelFetcher", model, instruction: "Find hotels in the city.", outputKey: "hotels" });
const synthesizer = new LlmAgent({ name: "Synthesizer", model, instruction: "Plan the trip from {flights} and {hotels}." });

export const tripResearch = new SequentialAgent({
  name: "TripResearch",
  subAgents: [new ParallelAgent({ name: "Fetch", subAgents: [flights, hotels] }), synthesizer]
});

// LoopAgent: the reviewer calls exit_loop to escalate; maxIterations caps the passes.
const exitLoop = new FunctionTool({
  name: "exit_loop",
  description: "Call this only when the tagline needs no further changes.",
  parameters: z.object({}),
  execute: (_input, context) => {
    if (context) context.actions.escalate = true;
    return {};
  }
});
const writer = new LlmAgent({ name: "Writer", model, instruction: "Write a tagline; when {feedback?} is set, write the next draft.", outputKey: "draft" });
const reviewer = new LlmAgent({
  name: "Reviewer",
  model,
  instruction: "Review {draft}. Call exit_loop when it is ready, else say what to change.",
  tools: [exitLoop],
  outputKey: "feedback"
});

export const refinementLoop = new LoopAgent({ name: "RefinementLoop", subAgents: [writer, reviewer], maxIterations: 5 });
