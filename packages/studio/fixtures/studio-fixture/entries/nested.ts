// Omega Studio fixture entry `nested` (one file per entry in the Studio fixture project).
//
//   input -> research (workflow step) -> final
//            research: input -> echo (tool step: echo_env reads STUDIO_FIXTURE_VAR) -> deep (workflow step) -> done
//                      deep: input -> note (decision) -> done
//
// Two levels of nesting, so `xray=1` expands `research` and cuts `deep`. The manifest gives this entry
// STUDIO_FIXTURE_VAR; echo_env returns it as-is, so a run shows whether execution saw the manifest value.
// No model is involved: the run is deterministic and never leaves the machine.
import { createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, subworkflowStep, tool, toolStep } from "@omega/core";

export const FIXTURE_VARIABLE = "STUDIO_FIXTURE_VAR";

/** Returns one environment variable as this process sees it. */
export const echoEnv = tool({
  name: "echo_env",
  description: "Return the value of one environment variable.",
  inputSchema: { name: "string" },
  execute: async ({ name }: { name: string }) => ({ name, value: process.env[name] ?? null })
});

export const deep = defineWorkflow({
  id: "deep",
  name: "Deep",
  steps: [inputStep("input"), decisionStep("note", { label: "Note" }), outputStep("done")]
});

export const research = defineWorkflow({
  id: "research",
  name: "Research",
  steps: [
    inputStep("input"),
    toolStep("echo", echoEnv, { arguments: { name: FIXTURE_VARIABLE } }),
    subworkflowStep("deep", deep),
    outputStep("done")
  ]
});

export const workflow = defineWorkflow({
  id: "nested",
  name: "Nested",
  steps: [inputStep("input"), subworkflowStep("research", research, { label: "Research" }), outputStep("final")]
});

export const app = createOmega({ trace: new InMemoryTraceSink() });
