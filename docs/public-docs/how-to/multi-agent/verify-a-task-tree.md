# Verify a task tree
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma2/verified-tree.ts applies-to=sdk -->

Accept a model's answer only when a check you run passes, split the task when the answer keeps failing, and refuse any verdict no executed check backs.

## When to use

- **A program can check the answer,** such as recomputing a total ([steps](#steps)).
- **A hard task should split** when the whole answer keeps failing ([Split the node, and add the parts back up](#split-the-node-and-add-the-parts-back-up)).
- **No verdict may pass without an executed check** ([Add a reviewer](#add-a-reviewer)).

<details><summary>Source</summary>

The live test runs the page's `certify`, `decompose`, `compose` and reviewer with a real model as the estimator: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/multi-agent/hma2/verified-tree.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI the first estimate asked for prices and failed the check; the second, given the evidence `recomputed 106.50; got NaN` as feedback, answered `$106.50` and passed. The OpenAI command below runs in the same file when `OPENAI_API_KEY` is set; that run has not been recorded.

</details>

## When not to use

- **Only another model can judge the answer** ([Plan, solve, verify](plan-solve-verify.md), [Write a model-graded judge](../production/write-a-model-graded-judge.md)).
- **The task does not need splitting.** A check after one run is enough ([Verify before you answer](../agents/verify-before-you-answer.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Verified task trees](../../orchestration/society.md#verified-task-trees) on the Societies page.
- To run on OpenAI, an `OPENAI_API_KEY`. The check below replays recorded responses and needs no key.

The example totals a purchase order. When the model's total fails the check twice, the tree splits the order into lines code can price, then checks the sum.

## Steps

<!-- steps -->
### Solve a node

`runVerifiedTaskTree` calls your `solve` for each node, with the failed check's evidence as `feedback` on a retry.

<!-- include: examples/docs/how-to/multi-agent/hma2/verified-tree.ts#L4-L43 -->
```ts
import {
  ORGAN_HOOK_CONTRACT_VERSION,
  createTaskLifecycleRunner,
  runAgent,
  runVerifiedTaskTree,
  type ChildComposer,
  type NodeCertifier,
  type NodeDecomposer,
  type NodeSolver,
  type OrganHook
} from "@omega/core";

export const CATALOG_USD: Record<string, number> = { widget: 12.5, gadget: 7.25, gizmo: 40 };
export const ORDER = [
  { sku: "widget", qty: 3 },
  { sku: "gadget", qty: 4 },
  { sku: "gizmo", qty: 1 }
];
export const GOAL = "Total in USD of order PO-7: 3 x widget, 4 x gadget, 1 x gizmo";
const lineOf = (goal: string) => /^(\d+) x (\w+)$/.exec(goal);
const cents = (usd: number) => Math.round(usd * 100) / 100;
const priceOf = (qty: string, sku: string) => cents(Number(qty) * CATALOG_USD[sku]!);

// Step 1: solve a node. A model estimates the whole order; code prices a single line.
const estimator = {
  name: "Estimator",
  instructions: "Answer with the order total in USD only, for example $12.34.",
  model: "openai:gpt-4o-mini"
};

export const solve: NodeSolver = async (node, { feedback }) => {
  const line = lineOf(node.goal);
  if (line) {
    return { output: priceOf(line[1]!, line[2]!), producer: { id: "pricer", lineage: ["sales"] } };
  }
  const ask = feedback ? `${node.goal}\nYour last answer was rejected: ${feedback}` : node.goal;
  const run = await runAgent(estimator, ask, { maxTurns: 1 }); // (1)
  const usd = Number(/\$(\d+(?:\.\d+)?)/.exec(String(run.content))?.[1]);
  return { output: usd, producer: { id: "estimator", lineage: ["sales"] } }; // (2)
};
```

<!-- annotations -->
1. One model turn per attempt.
2. Who produced the answer. A reviewer from the same lineage is not independent, and the tree refuses its verdicts.

### Certify it by running a check

A certificate says `pass`, `fail` or `insufficient`, with evidence and the kind of check. Only `pass` completes a node.

<!-- include: examples/docs/how-to/multi-agent/hma2/verified-tree.ts#L46-L56 -->
```ts
export const certify: NodeCertifier = async (node) => {
  const line = lineOf(node.goal);
  const expected = line
    ? priceOf(line[1]!, line[2]!)
    : cents(ORDER.reduce((sum, { sku, qty }) => sum + qty * CATALOG_USD[sku]!, 0));
  return {
    verdict: node.output === expected ? "pass" : "fail",
    evidence: `recomputed ${expected.toFixed(2)}; got ${String(node.output)}`, // (1)
    certificateKind: "execute"
  };
};
```

<!-- annotations -->
1. On a `fail`, this text reaches the next attempt as its `feedback`.

### Split the node, and add the parts back up

<!-- include: examples/docs/how-to/multi-agent/hma2/verified-tree.ts#L59-L63 -->
```ts
export const decompose: NodeDecomposer = async () => ({
  subgoals: ORDER.map(({ sku, qty }) => ({ goal: `${qty} x ${sku}` }))
});
export const compose: ChildComposer = (_parent, children) =>
  cents(children.reduce((sum, child) => sum + Number(child.output), 0));
```

After the children are verified, `compose` builds the parent's answer from them, and the same `certify` checks it.

### Add a reviewer

A reviewer is an [organ](../../reference/glossary.md#organ) in `gate` mode: it runs at the `verdict` point of every node and allows or denies the verdict.

<!-- include: examples/docs/how-to/multi-agent/hma2/verified-tree.ts#L66-L83 -->
```ts
export const reviewer: OrganHook = {
  version: ORGAN_HOOK_CONTRACT_VERSION,
  id: "reviewer",
  mode: "gate", // (1)
  points: ["verdict"],
  producer: { id: "reviewer", lineage: ["audit"] }, // (2)
  budget: { timeoutMs: 30_000, maxInvocations: 50 }, // (3)
  invoke: ({ certificate }) => {
    const executed = certificate?.certificateKind === "execute";
    return {
      effects: [{
        kind: "gate",
        decision: executed ? "allow" : "deny",
        evidence: executed ? "backed by an executed check" : "no executed check behind this verdict"
      }]
    };
  }
};
```

<!-- annotations -->
1. Only a `gate` organ may deny, and only at `certify` or `verdict`. `observe` adds evidence; `advise` adds advice to the next feedback.
2. The reviewer's own lineage. It must share nothing with a producer's id or lineage.
3. A gate that runs past `timeoutMs`, `maxInvocations` or `deadlineAt` denies the verdict. Bound a reviewer that calls a model.

### Run the tree

<!-- include: examples/docs/how-to/multi-agent/hma2/verified-tree.ts#L86-L104 -->
```ts
export async function main() {
  const result = await runVerifiedTaskTree(GOAL, {
    solve,
    certify,
    decompose,
    compose,
    hooks: [reviewer],
    maxAttemptsPerNode: 2, // (1)
    maxDepth: 1,
    onEvent: (event) => {
      if (["certify", "decompose", "compose_certify", "verified", "abandon"].includes(event.kind)) {
        const label = event.goal === GOAL ? "PO-7" : event.goal;
        console.log(`${event.kind} ${label}${event.detail ? `: ${event.detail}` : ""}`);
      }
    }
  });
  console.log(`verified=${result.verified} total=${String(result.root.output)}`);
  return result;
}
```

<!-- annotations -->
1. Two tries per node, and only the root may split. The defaults are 3 attempts and depth 3.
<!-- /steps -->

A failed check is retried with its evidence. After two failed checks or `maxAttemptsPerNode` attempts, the node is split, or abandoned when it may not split. A denied verdict abandons the node at once.

<details><summary>Source</summary>

The defaults (`packages/core/src/verified-task-tree.ts:362-366`); retry, split and abandon (`packages/core/src/verified-task-tree.ts:284-308`, `packages/core/src/verified-task-tree.ts:674-724`); composition (`packages/core/src/verified-task-tree.ts:778-806`); children solved at the same time (`packages/core/src/verified-task-tree.ts:758-776`); gate placement and lineage (`packages/core/src/task-tree-lifecycle.ts:193-247`, `packages/core/src/task-tree-lifecycle.ts:352-361`); a gate over its budget denies (`packages/core/src/task-tree-lifecycle.ts:329-351`, `packages/core/src/task-tree-lifecycle.ts:403-414`), tested in `examples/docs/how-to/multi-agent/hma2/verified-tree.test.ts:123-157`.

</details>

## Check that it works

Run the tree against two recorded, wrong estimates:

<!-- verified-by: examples/docs/how-to/multi-agent/hma2/verified-tree.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma2/verified-tree-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma2/verified-tree-output.ts -->
```text
certify PO-7: verdict=fail kind=execute
certify PO-7: verdict=fail kind=execute
decompose PO-7: children=3
certify 3 x widget: verdict=pass kind=execute
certify 4 x gadget: verdict=pass kind=execute
certify 1 x gizmo: verdict=pass kind=execute
verified 3 x widget
verified 4 x gadget
verified 1 x gizmo
compose_certify PO-7: verdict=pass
verified PO-7: by composition
verified=true total=106.5
```

The model said $96.50, then $104.00; neither passed. The three lines were verified at once, and their sum passed the root's check. The test also checks that the second request carried `recomputed 106.50; got 96.5`.

## Variations

<!-- tabs -->
<!-- tab: On OpenAI -->
> [!CAUTION]
> This calls the OpenAI API and bills your account: at most two calls, one per estimate of the whole order.

<!-- verified-by: examples/docs/how-to/multi-agent/hma2/verified-tree.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
OPENAI_API_KEY="<your key>" node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs examples/docs/how-to/multi-agent/hma2/verified-tree.ts
```
<!-- tab: Test the reviewer on its own -->
`createTaskLifecycleRunner` runs organs on one lifecycle point without a tree. `reviewOnce("execute")` returns `true`, and `reviewOnce("anchor")` returns `false`:

<!-- include: examples/docs/how-to/multi-agent/hma2/verified-tree.ts#L107-L119 -->
```ts
export async function reviewOnce(certificateKind: "execute" | "anchor") {
  const runner = createTaskLifecycleRunner({ runId: "review-check", hooks: [reviewer] });
  const node = {
    id: "n1", goal: GOAL, depth: 0, status: "solving", attempts: 1, childIds: []
  } as const;
  const verdict = await runner.invoke({
    point: "verdict",
    node,
    tree: { id: "t1", rootNodeId: "n1", nodes: [node] },
    certificate: { verdict: "pass", evidence: "looks right", certificateKind }
  });
  return verdict.allowed;
}
```

<!-- tab: A pass that nothing executed -->
With a certifier that only attests (`certificateKind: "anchor"`), the reviewer denies the verdict and the tree fails closed; without the reviewer, it accepts $96.50.
<!-- /tabs -->

For result memory, re-planning and fan-out before solving, see [VerifiedTaskTreeOptions](../../orchestration/society-options.md#verifiedtasktreeoptions). [Cookbook 50](../../../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md) adds an `observe` and an `advise` organ.

<details><summary>Source</summary>

Both runs are in `examples/docs/how-to/multi-agent/hma2/verified-tree.test.ts:79-96`, and `reviewOnce` in `examples/docs/how-to/multi-agent/hma2/verified-tree.test.ts:173-176`; the runner is `packages/core/src/task-tree-lifecycle.ts:260-277`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Pass `signal` to stop the tree and `budget` to bound it ([Stopping](../../orchestration/society-options.md#stopping-signal-and-budget)).
> - A `solve` or `certify` that throws, such as on a vendor 429, rejects `runVerifiedTaskTree` and stops every branch. Catch vendor errors in `solve`, and return an output your check fails.
> - Only your `certify` decides what `execute` means: the kind is a label the certifier sets, and the reviewer trusts it.

<details><summary>Source</summary>

`solve` and `certify` are awaited with no catch (`packages/core/src/verified-task-tree.ts:645-648`, `packages/core/src/verified-task-tree.ts:682-683`), tested in `examples/docs/how-to/multi-agent/hma2/verified-tree.test.ts:159-171`.

</details>

## If something goes wrong

- **The run throws `invalid organ hook "reviewer": gate hooks are only legal at certify/verdict, got: pre-solve`.** Place the gate at `certify` or `verdict`.
- **`verified` is `false` and the lifecycle events show the reviewer `skipped` with `producer-lineage-conflict`.** The reviewer's id or lineage overlaps the producer's. Give it its own lineage.
- **The tree retries the same wrong answer.** Put what was wrong in the certificate's `evidence`; it is the only thing the next attempt learns.
- **A retry passes by copying the expected value.** The evidence is the next attempt's feedback, and a real model copies a total from it (the live run did). Leave the expected value out of `evidence` when the model must work it out.

More errors are listed under [Societies and subagents](../../help/troubleshooting/societies-and-subagents.md).

<details><summary>Source</summary>

The organ checks and the lineage skip (`packages/core/src/task-tree-lifecycle.ts:260-271`, `packages/core/src/task-tree-lifecycle.ts:352-361`), tested in `examples/docs/how-to/multi-agent/hma2/verified-tree.test.ts:98-121`.

</details>

## Related

<!-- cards -->
- [Cookbook 50](../../../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md): the same order with three organs: audit, coach and reviewer.
- [Verified task trees](../../orchestration/society.md#verified-task-trees): how the tree decides.
- [VerifiedTaskTreeOptions](../../orchestration/society-options.md#verifiedtasktreeoptions): every option, with an example of each.
- [Scale workers elastically](scale-workers-elastically.md): many workers, one check over the joined result.
- [Verification](../../components/verification.md#certify-the-nodes-of-a-tree): certifiers, solvers and memory adapters for the tree.
<!-- /cards -->
