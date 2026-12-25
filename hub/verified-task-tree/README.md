# A task tree that proves its answers

## What it does

The goal is the total of purchase order PO-7. A model estimates it, and the tree accepts an answer only when an executed certificate passes: here the certifier recomputes the total from the price catalog. The estimate is wrong twice, so the tree decomposes the order into one node per line. A pricing member solves each line, each line has its own certificate, and the root is verified by a certificate over the lines. Three organs watch without the solver knowing: an auditor that records, a coach that tells the next attempt what to fix, and a reviewer that refuses any verdict not backed by an executed check.

## Run it with no key

```bash
omega hub run verified-task-tree
```

Without the Omega command line, in this folder:

```bash
npm install
node main.mjs
```

A scripted model plays the estimator. The tree, the certificates and the organs are real.

It prints:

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

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run verified-task-tree --live openai:gpt-6-luna
```

The estimator runs on your model, capped at six calls (two attempts). If your model gets the total right, the root verifies at once and nothing is decomposed.

## How it works

- `priceOrder` is the certifier: it recomputes the total from the catalog, so a verdict is a check that ran.
- `runVerifiedTaskTree` drives the attempts, the decomposition and the composition certificate.
- `createOrgans` holds the audit, coach and reviewer organs. The reviewer must come from a different lineage than the solver or the tree fails closed.
- Teaching version with more detail: cookbook recipe 50 in the Omega repository.

## Make it yours

- Change the order lines or the catalog prices and re-run.
- Replace the certifier with a check of your own, such as a unit test or a schema validation.

After a change, run the test and record the demo again:

```bash
omega hub check verified-task-tree --record
```
