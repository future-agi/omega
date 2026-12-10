// Omega Studio fixture entry `broken` (one file per entry in the Studio fixture project).
//
// It imports a package this project does not install, so it can never load. `omega dev` lists it with one
// `missing_dependency` error naming that package, and every other entry still serves.
import "@omega-fixture/not-installed";
import { defineWorkflow, inputStep, outputStep } from "@omega/core";

export const workflow = defineWorkflow({ id: "broken", name: "Broken", steps: [inputStep("input"), outputStep("final")] });
