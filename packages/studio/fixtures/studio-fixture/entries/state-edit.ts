// Omega Studio fixture entry `state-edit` (one file per entry in the Studio fixture project).
//
//   input -> draft (agent: answers FIRST_NOTE) -> final
//
// (Studio's graph document has no field for an agent step's `outputKey`, so the step does not write a channel itself.)
// Shared state declares two channels: `title` (a `last` channel: an edit REPLACES it) and `notes` (an `append` channel:
// an edit ADDS to it). `final` outputs the shared state, so a state edit made at the checkpoint after `draft`
// forks a run that stops before `final`; Continue runs `final`, and the edit is in its output. The model is a scripted function model: deterministic, keyless, local.
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";

export const FIRST_NOTE = "First note from the draft step.";
export const SEED_NOTE = "Seed note.";
export const ORIGINAL_TITLE = "Original title";
const MODEL_ID = "state-edit-function-deterministic";

const model = functionModel({ id: MODEL_ID, respond: () => FIRST_NOTE });

export const draftAgent = agent({ id: "draft-agent", name: "Draft", model: MODEL_ID, instructions: "Write one note.", memory: false });

export const workflow = defineWorkflow({
  id: "state-edit",
  name: "State edit",
  steps: [
    inputStep("input"),
    agentStep("draft", draftAgent),
    outputStep("final", { config: { inputFrom: "state" } })
  ],
  edges: [workflowEdge("input", "draft"), workflowEdge("draft", "final")],
  state: { channels: { title: { reducer: "last", default: ORIGINAL_TITLE }, notes: { reducer: "append", default: [SEED_NOTE] } } }
});

export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
