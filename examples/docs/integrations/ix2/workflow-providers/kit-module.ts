// A kit module for the omega-workflow-runtime-provider-kit CLI. The CLI imports this file, calls the
// default export (or the one --export names) with { args, cwd, env }, and accepts kit options or,
// as here, a finished kit result.
import { runOmegaLocalWorkflowRuntimeProviderKit } from "@omega/workflow-local-provider";

export default function invoiceBatch() {
  return runOmegaLocalWorkflowRuntimeProviderKit({
    id: "invoice-batch",
    handler: (request) => ({ status: "succeeded", output: `checked ${request.objective}` })
  });
}

export function failing() {
  return runOmegaLocalWorkflowRuntimeProviderKit({
    id: "invoice-batch",
    handler: () => ({ status: "failed", output: "the ledger service is down" })
  });
}
