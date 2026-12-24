# 50 · Verified task tree with a reviewer: accept an answer only when an executed check passes
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/50-verified-task-tree-with-reviewer/index.test.mjs applies-to=sdk -->

Demonstrates: [Verified task trees](../../../docs/public-docs/orchestration/society.md#verified-task-trees) · [Verify a task tree](../../../docs/public-docs/how-to/multi-agent/verify-a-task-tree.md) · [`VerifiedTaskTreeOptions`](../../../docs/public-docs/orchestration/society-options.md#verifiedtasktreeoptions) · [Organ](../../../docs/public-docs/reference/glossary.md#organ)

You build a pricing agent that may not be confidently wrong: `runVerifiedTaskTree` accepts an order total only when a certificate that recomputes it passes, and splits the order into lines when the estimate is wrong. Three [organs](../../../docs/public-docs/reference/glossary.md#organ), lifecycle hooks the solver never sees, watch the run: one records, one advises the next attempt, and one reviewer refuses any verdict that no executed check backs.

## When to use

- **An answer counts only when a certificate that recomputes it passes.** See [1. The four ports: solve, certify, decompose, compose](#1-the-four-ports-solve-certify-decompose-compose).
- **A wrong estimate should be split into smaller checked parts.** See [3. The run](#3-the-run).
- **Hooks the solver never sees should record and advise.** See [2. The organs](#2-the-organs).

## When not to use

- **You cannot write a certificate for the answer.** A review by an agent may be enough: [47 · Research and review society](../47-research-review-society/README.md).
- **The team's order is fixed and nothing is retried.** Use [46 · Planner, solver, verifier team](../46-planner-solver-verifier-team/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root. A scripted model plays the estimator, and it is wrong twice.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/50-verified-task-tree-with-reviewer/index.test.mjs -->
```bash
node examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs
```

<!-- output-of: node examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs -->
```text
certify         PO-7 total  verdict=fail kind=execute
certify         PO-7 total  verdict=fail kind=execute
decompose       PO-7 total  children=3
certify         3 x widget  verdict=pass kind=execute
certify         4 x gadget  verdict=fail kind=execute
verified        3 x widget
certify         4 x gadget  verdict=pass kind=execute
certify         1 x gizmo   verdict=pass kind=execute
verified        4 x gadget
verified        1 x gizmo
compose_certify PO-7 total  verdict=pass
verified        PO-7 total  by composition
verified=true total=106.5 (order total recomputed = 106.50; got 106.5)
reviewer judged 7 verdicts; audit saw 14 lifecycle points
```

The lines are solved two at a time, which is why the gadget's first failure prints before the widget is marked verified.
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account. The estimator usually makes one call per root attempt, two attempts at most, and the recipe refuses a seventh call.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-6-luna node examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs
```

If the model gets 106.50 right on its first try, the root is verified at once and nothing is decomposed. If it is wrong twice, the tree decomposes as it does keyless. The line pricer, the certificates and the organs are plain functions and make no model calls. If the root is not verified, the recipe prints the reason on stderr and exits 1.
<!-- /tabs -->

## How it works

### 1. The four ports: solve, certify, decompose, compose

<details><summary>Imports</summary>

<!-- include: examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs#L22-L24 -->
```js
import { ORGAN_HOOK_CONTRACT_VERSION, runAgent, runVerifiedTaskTree } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";
```

</details>

<!-- include: examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs#L50-L86 -->
```js
// 3. solve / certify / decompose / compose: the four functions the tree calls. The tree supplies the
//    control (retry, decompose, abandon); these supply the task knowledge. Every output records who
//    produced it, so a reviewer can prove it is independent of the producer.
export function createPorts({ estimator = createEstimatorModel() } = {}) {
  const solve = async (node, { feedback }) => {
    const line = lineOf(node.goal);
    if (line === undefined) {
      const ask = feedback === undefined ? node.goal : `${node.goal}\nYour previous answer was rejected: ${feedback}`;
      const run = await runAgent(
        { name: "estimator", instructions: "Answer with the order total in USD only, for example: $12.34.", model: estimator.id },
        ask,
        { providers: [estimator], maxTurns: 1 }
      );
      const amount = Number(/\$?\s*([\d,]+(?:\.\d+)?)/.exec(run.content)?.[1].replace(/,/g, ""));
      return { output: Number.isFinite(amount) ? amount : run.content, producer: { id: "estimator", lineage: ["team-pricing"] } };
    }
    // The pricing member reads its cache unless told to use the live catalog.
    const prices = /live catalog/.test(feedback ?? "") ? CATALOG_USD : CACHED_USD;
    return { output: cents(line.qty * prices[line.sku]), producer: { id: "line-pricer", lineage: ["team-pricing"] } };
  };

  // The certificate EXECUTES the check: it recomputes the answer from the catalog.
  const certify = async (node) => {
    const line = lineOf(node.goal);
    const expected = line === undefined ? ORDER_TOTAL : cents(line.qty * CATALOG_USD[line.sku]);
    const what = line === undefined ? "order total" : `${line.qty} x ${line.sku} @ ${CATALOG_USD[line.sku].toFixed(2)}`;
    return {
      verdict: node.output === expected ? "pass" : "fail",
      evidence: `${what} recomputed = ${expected.toFixed(2)}; got ${node.output}`,
      certificateKind: "execute"
    };
  };

  const decompose = async (node) => (lineOf(node.goal) === undefined ? { subgoals: ORDER.map((line) => ({ goal: `${line.qty} x ${line.sku}` })) } : { subgoals: [] });
  const compose = (_parent, children) => cents(children.reduce((sum, child) => sum + child.output, 0));
  return { solve, certify, decompose, compose, estimator };
}
```

The tree supplies the control flow, and these four functions supply the task knowledge:

- **`solve(node, { feedback, siblings })`** produces an output. The root asks the estimator model and passes on the rejection when it retries. The lines are priced from a cache that is stale for gadgets, unless the feedback says to use the live catalog. Every output names its `producer`, `{ id, lineage }`.
- **`certify(node)`** returns `pass`, `fail` or `insufficient`, with `evidence` and a `certificateKind`. Here it executes the check: it recomputes the expected amount and compares.
- **`decompose(node)`** returns subgoals. A line cannot be split further, so it returns none.
- **`compose(parent, children)`** builds a parent's output from its verified children, and the parent is certified again on it. The default composer only collects the children's outputs into a list, so pass your own when the answer is a reduction, as this sum is.

After each certificate, only an explicit `pass` completes a node:

- A `fail` is retried, with the certificate's evidence as the next attempt's feedback, until `maxAttemptsPerNode` (default 3) runs out or the route is judged dead. Then the node is decomposed.
- An `insufficient` certificate is never a pass. It forces decomposition, or abandons the node at the depth limit.
- A child that cannot be verified abandons its parent.

Children are solved concurrently, up to `concurrency` (default 4) at a time, and each one sees its already-verified siblings. Here the root fails twice, is split into three lines, and is verified by composition once all three pass.

<details><summary>Source</summary>

The defaults and the default composer: `packages/core/src/verified-task-tree.ts:340-367`. The composition certificate: `packages/core/src/verified-task-tree.ts:780-806`. The decision after a certificate: `packages/core/src/verified-task-tree.ts:279-304`. The retry with feedback: `packages/core/src/verified-task-tree.ts:718-720`. Children, their concurrency and the abandoned parent: `packages/core/src/verified-task-tree.ts:758-776`.

</details>

### 2. The organs

<!-- include: examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs#L88-L107 -->
```js
// 4. The organs. The mode is a ceiling: observe may only add evidence, advise may add advice, and
//    only a gate may deny, and only at certify or verdict. Hooks get a frozen copy of the node.
const organ = (id, mode, points, lineage, invoke) => ({ version: ORGAN_HOOK_CONTRACT_VERSION, id, mode, points, producer: { id, lineage }, invoke });

export function createOrgans({ reviewerLineage = ["team-review"], auditLog = [] } = {}) {
  const audit = organ("audit", "observe", ["post-solve", "verdict", "complete"], ["ops"], (ctx) => {
    auditLog.push(`${ctx.point} ${ctx.node.goal}${ctx.certificate ? ` -> ${ctx.certificate.verdict}` : ""}`);
    return { effects: [{ kind: "evidence", evidence: `audited ${ctx.node.id} at ${ctx.point}` }] };
  });
  const coach = organ("coach", "advise", ["verdict"], ["ops"], (ctx) =>
    ctx.certificate?.verdict === "fail" && lineOf(ctx.node.goal) !== undefined
      ? { effects: [{ kind: "advice", message: "Re-read unit prices from the live catalog; the cache is stale." }] }
      : { effects: [] }
  );
  const reviewer = organ("reviewer", "gate", ["verdict"], reviewerLineage, (ctx) => {
    const executed = ctx.certificate?.certificateKind === "execute" && ctx.certificate.evidence.length > 0;
    return { effects: [{ kind: "gate", decision: executed ? "allow" : "deny", evidence: executed ? "verdict backed by an executed check" : "no executed check behind this verdict" }] };
  });
  return [audit, coach, reviewer];
}
```

An organ is `{ version, id, mode, points, producer, invoke }`, with an optional `budget` of `maxInvocations`, `timeoutMs` and `deadlineAt`. The points are `pre-solve`, `post-solve`, `certify`, `verdict`, `decompose` and `complete`, and `complete` fires once per tree, on the root.

The mode is a ceiling:

- **`observe`** may return only `evidence`.
- **`advise`** may also return `advice`, which is appended to the next attempt's feedback after the certificate evidence. That is how the coach gets the gadget's second attempt to read the live catalog.
- **`gate`** must return exactly one `allow` or `deny`, and may sit only at `certify` or `verdict`.

An organ that breaks its ceiling or throws is recorded as a `failed` event. A failed `observe` or `advise` organ changes nothing, and a failed gate denies.

The reviewer is a gate, and a gate that denies at `verdict` abandons the node on the spot, with no retry. So this reviewer judges whether a verdict is backed by an executed check, and it allows failed certificates too; the tree's own retries handle those.

Before a gate runs, the runner compares the gate's `producer` lineage with the node's. If any id overlaps, the gate is skipped with `producer-lineage-conflict`, and the invocation is denied. A reviewer cannot vouch for its own team's work.

Each invocation gets one deep, frozen copy of the node, tree and certificate. A hook that assigns to `ctx.node` throws inside itself, is recorded as `failed`, and cannot change what a later gate sees. Hooks are checked when the tree starts: a malformed hook throws `TypeError: invalid organ hook "<id>": …`, and so does a duplicate id.

<details><summary>Source</summary>

The points: `packages/core/src/task-tree-lifecycle.ts:7-15`. The ceiling: `packages/core/src/task-tree-lifecycle.ts:507-525`. A failure, and a failed gate denying: `packages/core/src/task-tree-lifecycle.ts:404-417`. Advice joins the feedback: `packages/core/src/verified-task-tree.ts:935-938`. A gate denial at `verdict`: `packages/core/src/verified-task-tree.ts:685-692`. The lineage check: `packages/core/src/task-tree-lifecycle.ts:351-361`. The frozen copy: `packages/core/src/task-tree-lifecycle.ts:317-319`, `packages/core/src/task-tree-lifecycle.ts:423-465`. The start-up checks: `packages/core/src/task-tree-lifecycle.ts:217-221`, `packages/core/src/task-tree-lifecycle.ts:262-267`.

</details>

### 3. The run

<!-- include: examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs#L109-L127 -->
```js
// 5. The run. Leaves are solved two at a time; each node gets at most two attempts.
export async function priceOrder({ ports = createPorts(), hooks = createOrgans(), maxDepth = 2, onEvent } = {}) {
  const events = [];
  const result = await runVerifiedTaskTree(ROOT_GOAL, {
    solve: ports.solve,
    certify: ports.certify,
    decompose: ports.decompose,
    compose: ports.compose,
    hooks,
    maxDepth,
    maxAttemptsPerNode: 2,
    concurrency: 2,
    onEvent: (event) => {
      events.push(event);
      onEvent?.(event);
    }
  });
  return { result, events };
}
```

`onEvent` receives the tree's own events, each with the node id, goal and a `detail` string. This run emits `enter`, `certify`, `decompose_decided`, `decompose`, `dispatch`, `compose_certify` and `verified`; a failed node emits `abandon`. With organs attached, `result.lifecycleEvents` holds every organ event: `activated`, `completed`, `skipped` or `failed`, with `organId`, `mode`, `point` and `nodeId`.

<details><summary>Source</summary>

Tree events: `packages/core/src/verified-task-tree.ts:374-385`. Organ events: `packages/core/src/task-tree-lifecycle.ts:300-313`. The result: `packages/core/src/verified-task-tree.ts:845-853`.

</details>

## What the test proves

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- the tree verifies 106.50, with the root verified by composition after two failed estimates, and the estimator's second prompt carries `order total recomputed = 106.50; got 96.5`;
- the gadget line's second attempt receives the certificate evidence followed by the coach's advice;
- without the coach, the gadget stays priced from the cache at 28, and the tree fails with `root unverified`;
- a reviewer from the solver's lineage (`team-pricing`) is skipped with `producer-lineage-conflict`, and the root is abandoned at its first verdict;
- a certifier that only attests (`certificateKind: "anchor"`) is denied by the reviewer, and without the reviewer the same run accepts $96.50;
- an `observe` organ that returns a gate effect is recorded as `failed` without blocking the tree, and one that writes to `ctx.node` fails while the tree still verifies;
- an `insufficient` certificate at the depth limit abandons the node after one attempt.

## Limits

> [!WARNING]
> **Limits.**
> - The tree is only as trustworthy as `certify`. A certifier that returns `pass` without executing anything makes the tree a rubber stamp, and the reviewer's `certificateKind` check reads only what your own certifier claims.
> - When `solve` returns no `producer`, there is nothing to compare, so every gate runs.
> - A gate deny at `verdict` is final for that node. Deny only for reasons a retry cannot fix.
> - Each attempt is a fresh `solve`, and the tree has no wall-clock or spend limit of its own. Size `maxAttemptsPerNode`, `maxDepth` and `concurrency` to your budget.
> - `runVerifiedTaskTree` does not catch a throwing `solve`. A live estimator whose reply stays empty makes `runAgent` throw, and the tree rejects with that error.
> - `replan`, solve-time `discoveries`, `memory` and `fanOut` are not shown here. When a hook or `solve` changes the live tree, use `concurrency: 1`; when you set `memory`, also set `contextOf`.

<details><summary>Source</summary>

A missing producer skips the lineage check: `packages/core/src/task-tree-lifecycle.ts:351`. `solve` is awaited without a catch: `packages/core/src/verified-task-tree.ts:647`. The dynamic-tree options and their advice: `packages/core/src/verified-task-tree.ts:161-199`, `packages/core/src/verified-task-tree.ts:222-235`.

</details>

## Try this

- Remove `compose` from `priceOrder`. The default composer returns a list of the lines, the composition certificate fails on it, and the tree ends `root unverified`.
- Change `concurrency` to 1 in `priceOrder`. The lines are solved one at a time, so the widget is verified before the gadget's first certificate prints.
- Pass `createOrgans({ reviewerLineage: ["team-pricing"] })` as `hooks`. The reviewer is skipped at the first verdict, the root is abandoned, and the estimator is called once.

## Next

<!-- cards -->
- [Verify a task tree](../../../docs/public-docs/how-to/multi-agent/verify-a-task-tree.md): the same pattern as a task, step by step.
- [49 · Society tree and elastic workers](../49-society-tree-and-elastic-workers/README.md): a tree of societies whose verifier grows a helper when a verdict fails.
- [Societies](../../../docs/public-docs/orchestration/society.md#verified-task-trees): where the verified task tree sits among the other multi-agent shapes.
- [Society options](../../../docs/public-docs/orchestration/society-options.md#verifiedtasktreeoptions): every `VerifiedTaskTreeOptions` field.
<!-- /cards -->
