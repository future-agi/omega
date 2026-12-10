# Adopting `@omega/agent-harness`

`@omega/agent-harness` exposes a reusable `AgentRunner` contract and a reference
composition of Omega's tools, governance, profiles, and cognitive organs. Adopt
the narrowest surface that fits the caller.

## Use the complete runner

Use `createHarnessAgent(...)` when the caller wants the package to own per-task
composition:

```ts
import { createHarnessAgent, fullProfile } from "@omega/agent-harness";

const agent = createHarnessAgent({
  provider,
  profile: fullProfile()
});

const result = await agent.runTask({
  taskId: "example-1",
  goal: "Inspect the workspace and produce report.md",
  workdir
});
```

`runTask` resolves to an `AgentTaskResult`. Its status describes how the runtime
ended; it is not an external benchmark verdict. A benchmark adapter remains
responsible for preparing the environment and applying its independent grader.

The complete runner creates fresh tools, governance, organs, and runtime state for
each task. This prevents mutable organ state and tool registries from leaking
between attempts. Durable cross-task memory must be an explicit profile choice.

## Use the host-owned runtime composition

Use `createHarnessRuntimeComposition(...)` when an existing runtime already owns
its tool registry, sandbox, approval policy, memory, tracing, and lifecycle. This
keeps those host responsibilities intact while making the profile, completion
contract, organs, resolved manifest, and provenance package-owned:

```ts
import { createAlphaParityRuntimeComposition } from "@omega/agent-harness/agent";

const composition = createAlphaParityRuntimeComposition();
const organs = composition.buildOrgans({
  provider: taskScopedProvider
});
const instructions = composition.composeInstructions(hostInstructions);
```

Construct organ wiring per independent task or session. Several organs accumulate
state, so sharing one returned object across unrelated runs can leak context. Pass
the provider that already carries the caller's timeout, spend, and cancellation
boundaries. `composition.reference` is static wiring only and cannot attest to a
task. A release completion exposes exactly one runtime capability: a strict verified
`AgentTaskResult.alphaParityReceipt`, or an explicitly unverified
`AgentTaskResult.alphaParityExecutionAttestation` when isolated execution completed
but public requirement-to-check records were either absent or could not all be verified. Validate the live object with
`assertAlphaParityReceipt(...)` or `assertAlphaParityExecutionAttestation(...)` before
serialization. An execution attestation proves execution, isolation, operations, and
cleanup only; it is not a quality result and can be promoted only when an independent
official grader bound to the same task passes. Serialized archives cannot be revived
into either live capability.

## Integration checklist

1. Choose a profile and make every non-default toggle explicit.
2. Inject a provider or model configuration; do not read credentials from source.
3. Confine each task to its intended sandbox and workspace.
4. Keep approval, spend, syscall, and network policy with the owning runtime.
5. Treat traces and benchmark output as generated state under `.omega/`.
6. Validate composition provenance/reference for selected profile, tool inventory,
   and constructed organ keys; accept alpha run evidence only through the matching
   live receipt or execution-attestation validator.
7. Run package checks from the repository root:

```sh
pnpm --filter @omega/agent-harness typecheck
pnpm --filter @omega/agent-harness test
```
