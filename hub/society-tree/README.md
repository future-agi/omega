# A society tree that grows when it is wrong

## What it does

A society is a group of agents with a shared goal. Here the goal is to pick a widget vendor that delivers within 14 days. Two sub-societies research one vendor each in parallel, a root society reads what they hand back and recommends one, and an independent verifier checks every node. When the root's pick breaks the deadline the verifier rejects it and the tree grows a helper sub-society that fixes it. Part two writes release notes with one worker per changed package, forks only the missing sections when a worker fails, and verifies the join.

## Run it with no key

```bash
omega hub run society-tree
```

Without the Omega command line, in this folder:

```bash
npm install
node main.mjs
```

Scripted models play the planner and the workers; the tree, the verifier, the fan-out limits and the second round are real.

The summary numbers children in expansion order and lists the two vendor teams’ verdicts in charter order. The trace retains the runtime IDs and event order.

It prints:

```text
tree: 4 nodes, depth 1, succeeded=true
  expanded node-1: seeded "Research vendor Acme"
  expanded node-2: seeded "Research vendor Bolt"
  verify node-1 (node-output): ok
  verify node-2 (node-output): ok
  verify vendor-choice (node-output): rejected, Bolt lead time 21d misses the 14-day deadline
  expanded node-3: add-verifier "Resolve the unmet goal (the team struggled — verification failed: Bolt l…"
  verify node-3 (node-output): ok
  verify vendor-choice (post-merge): ok
  final: RECOMMEND Acme unit=$12.50 lead=9d
elastic: accepted=true rounds=2 peakMembers=5 peakInFlight=2
  round 1: api, billing, search, web, mobile
  round 2: billing
## api
- orders endpoint returns 409 on a duplicate idempotency key
- rate limit raised to 200 requests per minute

## billing
- invoices show the tax rate per line

## search
- typo-tolerant matching for product names

## web
- checkout keeps the cart after a session timeout

## mobile
- push notifications for shipped orders
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run society-tree --live openai:gpt-6-luna
```

Part two's section writers run on your model. Part one stays scripted: one tree run makes up to twelve model calls, so the live run covers only the release notes, at most twelve calls.

## How it works

- `runSocietyTree` in `main.mjs` builds the tree: sub-societies, the root, the verifier and the rule that grows a helper after a rejection.
- `runElasticSociety` sizes the crew from the data: one worker per package, at most two at a time, joined and verified; the next round forks only the gaps.
- The scripted models are plain turns you can read in the file; swap them for real agents one at a time.
- Teaching version with more detail: cookbook recipe 49 in the Omega repository.

## Make it yours

- Change the vendors and the deadline in `main.mjs` and watch which node the verifier rejects.
- Raise or lower the parallel limit of part two and see the rounds change.

After a change, run the test and record the demo again:

```bash
omega hub check society-tree --record
```
