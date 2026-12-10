# Neutral Runtime Adapter Example

This example is the provider-package boundary for external agent, workflow, realtime, UI, and tool runtimes.

Core rule: Omega owns the semantic ledger. Provider packages translate their runtime into `omega-runtime-adapter-bridge/v0` manifests, readiness receipts, lifecycle receipts, invocation receipts, status-poll receipts, callback receipts, and trace refs. Provider packages should not introduce product-level primitive names or store resolved secret values in records.

Run the smoke:

```bash
pnpm --filter '@omega/core...' build  # after pnpm install --frozen-lockfile
pnpm exec tsx examples/runtime-adapter/operator-smoke.ts
```

Run the adapter server directly:

```bash
pnpm --filter '@omega/core...' build  # after pnpm install --frozen-lockfile
PORT=8789 pnpm exec tsx examples/runtime-adapter/neutral-adapter.ts
```

The example covers:

- a neutral runtime manifest with protocol, capability, credential, evidence, policy, rollback, and status endpoint refs;
- runtime-adapter schema validation through `validateOmegaRuntimeAdapterDocument(...)`;
- readiness and promotion lifecycle receipts before invocation;
- bridge dispatch and status polling through `dispatchOmegaRuntimeAdapterBridge(...)` and `pollOmegaRuntimeAdapterInvocationStatus(...)`;
- a registry payload that validates against `schemas/runtime-adapter.schema.json`;
- credential references are resolved for each call; review caller-supplied content separately.

Provider packages should layer on top of this shape:

- `@omega/<runtime-family>-adapter`: generic package boundary for one runtime family;
- `@omega/<runtime-family>-<provider>`: concrete package that maps a provider SDK into the neutral adapter boundary;
- package exports should provide manifest builders, readiness helpers, optional local smoke servers, and callback/status mappers;
- release gates should consume Omega readiness/lifecycle/invocation records, not provider-local state.
