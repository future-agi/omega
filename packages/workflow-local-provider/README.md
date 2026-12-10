# @omega/workflow-local-provider

A reference workflow runtime provider. `startOmegaLocalWorkflowRuntimeProvider(config)` starts an HTTP server on `127.0.0.1` (port 0 unless you pass one) that speaks Omega's runtime-adapter bridge protocol and answers each invocation with a handler you pass. The default handler does no work: it answers `succeeded` with the output `local workflow completed: <objective>`. It is the base that [`@omega/workflow-graph-provider`](../workflow-graph-provider/README.md) builds on, and a template for wrapping your own runtime.

It is open source (Apache-2.0), private to this workspace (`"private": true`) and not published to npm. Build the repository (`pnpm install && pnpm build`); from the repository root it also resolves by name as `@omega/workflow-local-provider`.

## What is in it

- `startOmegaLocalWorkflowRuntimeProvider(config)`: returns the running server, its manifest and adapter, `token` and `headers`, `createReadiness()` and `close()`. Send `provider.headers` with every call to `/invoke` and `/status`: a call without the token gets `401`. Nothing rotates the token: restart the provider with a new `token`, and the old one gets `401`.
- `createOmegaLocalWorkflowRuntimeAdapterConfig` and `createOmegaLocalWorkflowRuntimeManifest`.
- `runOmegaLocalWorkflowRuntimeSmoke` and `runOmegaLocalWorkflowRuntimeProviderKit`: start the provider, run the [`@omega/workflow-runtime-adapter`](../workflow-runtime-adapter/README.md) conformance check against it, and close it.

No cookbook uses this package directly. [Cookbook 70](../../examples/cookbook/70-external-runtime-adapter/README.md) uses the graph provider built on it.

## Read more

- [A2A and runtime adapters](../../docs/public-docs/integrations/protocols/a2a.md).
