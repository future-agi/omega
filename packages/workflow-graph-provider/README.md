# @omega/workflow-graph-provider

Serves an Omega `AgentWorkflow` graph as a runtime behind the runtime-adapter bridge. It is [`@omega/workflow-local-provider`](../workflow-local-provider/README.md) with a handler that runs your graph through `AgentWorkflowRunner`: a `workflow_run` invocation runs the graph, and a `workflow_resume` invocation continues a waiting run (for example one stopped at an approval node) from its checkpoint. Give it a `workflowStore` (for example a `FileWorkflowRunStore`) to keep runs across a restart of the provider.

It is open source (Apache-2.0), private to this workspace (`"private": true`) and not published to npm. Build the repository (`pnpm install && pnpm build`); from the repository root it also resolves by name as `@omega/workflow-graph-provider`.

## What is in it

- `startOmegaGraphWorkflowRuntimeProvider(config)`: starts the provider on `127.0.0.1`. Send `provider.headers` (its bearer token) with every call. A waiting approval is answered through `provider.approve(decision)`, or `POST` to `provider.approvalsUrl`, and each decision names its `approver`, recorded as given, not authenticated. A job whose `metadata` carries `workflowApprovals`, or whose `metadata.workflowResumes` names an approval step instead of a wait step, is refused.
- `submitOmegaGraphWorkflowApproval(manifest, decision, { headers })`: records a decision from another process.
- `createOmegaGraphWorkflowRuntimeHandler`, `createOmegaGraphWorkflowRuntimeAdapterConfig` and `createOmegaGraphWorkflowRuntimeManifest`.
- `runOmegaGraphWorkflowRuntimeSmoke`, `runOmegaGraphWorkflowRuntimeResumeSmoke`, `runOmegaGraphWorkflowRuntimeSessionCommunicationSmoke` and `runOmegaGraphWorkflowRuntimeProviderKit`.

**The provider kit needs a workflow that pauses.** `runOmegaGraphWorkflowRuntimeProviderKit` dispatches a run and then resumes it from a checkpoint. A workflow that runs straight through to its output fails the kit with `Invocation returned runtime status succeeded; expected waiting or running or accepted.` Give the kit a workflow with an approval node, as its own tests do, and pass each decision in `resumeApprovals`, for example `[{ approvalId: "<approvalId>", approved: true, approver: "release-bot", reason: "..." }]`. The kit records them through `provider.approve` before it sends the resume. A decision in `resumeMetadata.workflowApprovals` is refused, and the kit is not ready.

## Example

From [cookbook 70](../../examples/cookbook/70-external-runtime-adapter/README.md), which runs without an API key: a release-notes workflow (draft, approval, publish) served with a file-backed run store, so the approval can be answered after the provider restarts.

<!-- include: examples/cookbook/70-external-runtime-adapter/index.mjs#L176-L185 -->
```js
// 6. The provider: an HTTP server on 127.0.0.1 with the same /invoke and /status routes. Its workflow
//    runs are written to a FileWorkflowRunStore, so restarting it means starting a new one on that file.
export function startReleaseNotesProvider({ storePath, model }) {
  return startOmegaGraphWorkflowRuntimeProvider({
    id: "release_notes_flow",
    workflow: releaseNotesWorkflow(model.id),
    runtimeFactory: () => new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
    workflowStore: new FileWorkflowRunStore(storePath)
  });
}
```

## Read more

- [Workflows](../../docs/public-docs/orchestration/workflows.md) and [A2A and runtime adapters](../../docs/public-docs/integrations/protocols/a2a.md).
