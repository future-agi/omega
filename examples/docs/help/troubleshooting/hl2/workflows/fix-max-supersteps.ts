// Fix for "Workflow exceeded max supersteps": give the run more rounds. Each round runs every step
// that is ready; round numbers keep counting across resumes, so a run resumed many times needs more.
import { createOmega, type JsonObject, type OmegaWorkflow } from "@omega/core";

export async function main(workflow: OmegaWorkflow, input: JsonObject) {
  const app = createOmega();
  return app.runWorkflow(workflow, input, { maxSupersteps: 256 }); // (1)
}
