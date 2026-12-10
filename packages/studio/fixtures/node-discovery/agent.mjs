import "./model-env.mjs";
import { Agent } from "@mastra/core/agent";
import { model } from "./model.mjs";

// Authored fixture, not an unchanged official quickstart. The static SDK import
// selects the installed Mastra adapter; this is a genuine, unmodified Agent.
export const agent = new Agent({
  id: "node-discovery-agent",
  name: "Node Discovery Agent",
  instructions: "Return the marker response produced by the supplied model.",
  model
});
