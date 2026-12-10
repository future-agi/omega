import { runOmegaLocalWorkflowRuntimeSmoke } from "@omega/workflow-local-provider";

const result = await runOmegaLocalWorkflowRuntimeSmoke();
console.log(JSON.stringify(result, null, 2));
