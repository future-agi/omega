---
name: omega-integration-author
description: Add or document an Omega integration, such as a model provider, a memory backend, or a realtime, robotics or workflow runtime provider. It runs the conformance kit, writes a keyless tested example, fills the integration page template and picks the evidence badge the tests support. Use when writing or reviewing an integration or its page under docs/public-docs/integrations/.
license: Apache-2.0
---

# Author an Omega integration

An integration page says only what a test proves. Its badge names the strongest evidence that exists, and its example is a file CI runs. Read the omega-core skill first ([`../omega-core/SKILL.md`](../omega-core/SKILL.md)).

## 1. Run the conformance kit

Each kind of integration has a kit that grades it against the reference behaviour. Run it before you write the page, and keep its report.

| Integration | Kit | From | A recipe that runs it |
| --- | --- | --- | --- |
| Model provider | `runOmegaModelProviderConformanceKit`, or the `omega-model-provider-kit` command | `@omega/model-provider-adapter` | [cookbook 11](../../examples/cookbook/11-byo-provider-adapter/README.md) |
| Memory backend | `runMemoryStoreConformance` | `@omega/memory` | [cookbook 34](../../examples/cookbook/34-portable-memory-and-byo-backend/README.md) |
| Realtime provider | `runOmegaRealtimeProviderConformanceKit`, or `omega-realtime-provider-kit` | `@omega/realtime-adapter` | [cookbook 67](../../examples/cookbook/67-realtime-room-agent/README.md) |
| Robotics provider | `runOmegaRoboticsProviderConformanceKit`, or `omega-robotics-provider-kit` | `@omega/robotics-adapter` | [cookbook 68](../../examples/cookbook/68-ros2-robot-safe-conformance/README.md) |
| Workflow runtime provider | `runOmegaWorkflowRuntimeProviderConformanceKit`, or `omega-workflow-runtime-provider-kit` | `@omega/workflow-runtime-adapter` | none; the package's own tests run it |

A model provider is certified with a one-time challenge phrase; `live` is your statement that a real model answered, and the kit takes it on trust:

<!-- include: examples/cookbook/11-byo-provider-adapter/index.mjs#L163-L175 -->
```js
// 6. Certify it. The kit sends one smoke request with a fresh challenge phrase, then grades five gates.
//    `live` is your declaration that a real model answered; the kit takes it on trust. `ready` needs
//    every gate passed, so a run with live: false ends "warning", not ready. redactionSecrets lists the
//    values that must never appear in the evidence: a hit fails the no_secret_values gate and is redacted.
export async function certifyProvider({ provider, apiKey, live = false, requireLive = false }) {
  return runOmegaModelProviderConformanceKit({
    provider,
    live,
    requireLive,
    requiredModalities: ["text"],
    redactionSecrets: [apiKey]
  });
}
```

A memory backend is seeded with the same records as a reference in-memory store, and must return the same results for the same queries:

<!-- include: examples/cookbook/34-portable-memory-and-byo-backend/index.mjs#L117-L134 -->
```js
// 4. Prove the backend. The kit seeds the same records into your store and into a reference
//    InMemoryMemoryStore, runs the same queries with every retrieval leg on, and demands byte-identical
//    results; it also checks that perturbed inputs change the output and that tenants cannot leak.
export async function proveBackend(dir, StoreClass = JsonlMemoryStore) {
  let opened = 0;
  return runMemoryStoreConformance(
    {
      name: StoreClass.name,
      legs: "options",
      create: async (legs, bundle) => {
        const store = await StoreClass.open(join(dir, `${StoreClass.name}-kit-${(opened += 1)}.jsonl`), legs);
        await seedMemoryStoreExact(store, bundle);
        return store;
      }
    },
    { embedder: createForgeEmbedder(), lexical: true, graph: true }
  );
}
```

## 2. Write the tested example

The page's Minimal example is included from `examples/docs/integrations/<area>/<name>.ts`, and a test beside it runs it with no key and no network. For a vendor CI has no key for, the test replays the vendor's recorded responses through `fetch` with `withReplay` from `@omega/core/testing`, so the real provider code runs. A test that names a recorded fixture under `examples/docs/_fixtures/` imports `withReplay` from `examples/docs/_shared/replay-fetch.ts` instead, which loads fixtures by name. The template:

<!-- include: examples/docs/_templates/integration/anthropic.ts#L4-L25 -->
```ts
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

  const result = await runAgent(
    {
      name: "Math",
      instructions: "Use the add tool.",
      model: "anthropic:claude-sonnet-4-6",
      tools: [add]
    },
    "What is 27 + 15?"
  );
  console.log(result.content);
  return result;
}
```

The rules the runner enforces (`examples/docs/README.md`): the file exports `async function main()`, a test in the same directory imports it, providers are built inside `main()`, model ids come from `examples/docs/_shared/models.ts`, and shown lines stay at 100 characters or fewer.

## 3. Fill the page template

An integration page's line 2 is `<!-- page: type=integration status=ready evidence=<class> -->`, plus `requires=hosted` when it needs a hosted Omega server. Its sections, in this order:

1. `## At a glance`: what it supports, its environment variables, and a link to its reference entry.
2. `## Set up`: credentials, and the service to install or start. A command CI does not run goes in a `text` fence labelled "Not run by CI".
3. `## Minimal example`: the included file from step 2. For a replayed vendor, add a note that CI tests it against recorded responses and does not call the vendor.
4. `## Options`: a fields table.
5. `## Limits`: exactly one `> [!WARNING]` callout titled **Limits.**, in the present tense.
6. `## Related`.

## 4. Choose the evidence badge

Pick the strongest class the evidence supports, never a stronger one:

| `evidence=` | Choose it when |
| --- | --- |
| `ci` | A CI job runs the page's example with no key, against the real thing or its in-process stand-in. |
| `ci-replay` | CI runs the real provider code against recorded responses in the vendor's wire format, and makes no live call. |
| `daemon` | The conformance kit passed against a real server started by hand (for example in Docker); CI starts none. |
| `fake-live` | CI runs against a fake transport, and a live smoke ran by hand. |
| `unit` | Only unit tests cover it. |
| `none` | No tested example exists. The page then shows no `ts` or `js` code, and its Limits callout says so. |

A kit report from a hand run is `daemon` or `fake-live` evidence, not `ci`. A kit that ran with `live: false` has not been checked against a real model.

## 5. Run the gates

<!-- verified-by: scripts/check-public-docs.test.mjs -->
```bash
node scripts/check-public-docs.mjs --paths docs/public-docs/integrations/<area>/<name>.md
```

Then `node scripts/check-doc-outputs.mjs --paths <the page>`, `pnpm docs:snippets` and `pnpm docs:typecheck`. Fix a failure at the page; never add it to `scripts/docs/gates/baseline.json`.

## Review checklist

- [ ] The kit ran, and its report supports the badge.
- [ ] The Minimal example is an include from a file with a test beside it.
- [ ] Every option in the Options table is explained under it.
- [ ] Limits is one callout, in the present tense, and says what no test covers.
- [ ] No claim on the page is stronger than its evidence.
