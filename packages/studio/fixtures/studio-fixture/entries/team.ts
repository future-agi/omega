// Omega Studio fixture entry `team` (one file per entry in the Studio fixture project).
//
//   input -> researcher -> writer -> final   (defineTeam: each agent is given the original input and the previous agent's answer)
//
// Both agents use one function model from @omega/core/testing: deterministic, keyless, never leaves the
// machine. The module exports the team graph and an `app` to run it with.
import { agent, createOmega, defineTeam, InMemoryTraceSink } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const MODEL_ID = "team-function-deterministic";

/** Deterministic: each agent answers with a fixed line naming its role. */
const model = functionModel({
  id: MODEL_ID,
  respond: (request) => (JSON.stringify(request.messages).includes("Write") ? "Draft: the order ships tomorrow." : "Notes: order A-1001 shipped.")
});

export const researcher = agent({ id: "researcher", name: "Researcher", model: MODEL_ID, instructions: "Research the question.", memory: false });
export const writer = agent({ id: "writer", name: "Writer", model: MODEL_ID, instructions: "Write the answer from the notes.", memory: false });

export const team = defineTeam({ id: "team", name: "Team", agents: [researcher, writer] });

export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
