# @omega/workflow-runtime-adapter

Provider-neutral helpers for putting a workflow runtime (yours, or one of Omega's) behind Omega's runtime-adapter bridge (`omega-runtime-adapter-bridge/v0`). You describe the runtime in a manifest, bind its credentials, compute its readiness, and run a conformance check that dispatches a run (and, when you ask, a resume) and turns the result into release evidence and a proof receipt.

It is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package.

## What is in it

- `createOmegaWorkflowRuntimeProviderAdapter(config)` and `createOmegaWorkflowRuntimeAdapterManifest(config)`: describe the runtime.
- `resolveOmegaWorkflowRuntimeAdapterCredentials`, `createOmegaWorkflowRuntimeCredentialBindings` and `createOmegaWorkflowRuntimeAdapterReadiness`: credentials and readiness.
- `runOmegaWorkflowRuntimeAdapterConformance` and `runOmegaWorkflowRuntimeProviderConformanceKit`, with `omegaWorkflowRuntimeAdapterConformanceReportToReleaseEvidence` and `omegaWorkflowRuntimeAdapterConformanceReportToProofReceipt`.
- The `omega-workflow-runtime-provider-kit` bin: runs the kit options that a module you name exports.

Two providers are built on it: [`@omega/workflow-local-provider`](../workflow-local-provider/README.md) and [`@omega/workflow-graph-provider`](../workflow-graph-provider/README.md). To register and invoke any bridge runtime from the command line, use `omega runtime-adapter`, which [cookbook 70](../../examples/cookbook/70-external-runtime-adapter/README.md) walks through.

## Read more

- [A2A and runtime adapters](../../docs/public-docs/integrations/protocols/a2a.md).
- [CLI reference: `omega runtime-adapter`](../../docs/public-docs/reference/cli.md#omega-runtime-adapter).
