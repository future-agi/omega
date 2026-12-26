# A research society that checks every quote

## What it does

A planner splits a question (should a bus depot go electric?) into facets. One researcher per facet works in parallel: it searches a small set of pages, reads one and records claims, each with the quote it relies on. A claim counts only after a check that reads the saved page, not the researcher's words: the quote must be word for word in the page, and every number in the claim must be in the quote or be the percent change between two numbers in it. One researcher invents a quote on its first try and is refused; it retries with the real one. A reviewer then accepts the facets that have verified claims, and the report cites only those.

## Run it with no key

```bash
omega hub run research-society
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

Scripted models play the planner and the researchers. The pages, the parallel crew, the claim check and the report are real code.

It prints:

```text
question: Should Norhaven Transit move the Harbour depot's buses to battery power?
facets: fleet, cost, grid, winter
verified fleet  The depot runs 40 diesel buses.
refused  cost   the quote is not word for word in norhaven.example/costs
verified cost   A battery bus costs 20 percent less to run than a diesel bus (400 against 500 thousand euros a year).
verified grid   The grid connection supports 25 chargers, fewer than the 40 a full conversion needs.
verified winter Battery buses completed 97 percent of scheduled winter trips in the pilot.
report:
  fleet   The depot runs 40 diesel buses. [norhaven.example/fleet]
  cost    A battery bus costs 20 percent less to run than a diesel bus (400 against 500 thousand euros a year). [norhaven.example/costs]
  grid    The grid connection supports 25 chargers, fewer than the 40 a full conversion needs. [norhaven.example/grid]
  winter  Battery buses completed 97 percent of scheduled winter trips in the pilot. [norhaven.example/pilot]
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run research-society --live openai:gpt-6-luna
```

Your model plays the planner and every researcher. A live run takes its own path; the cap is eighty model calls (four facets, at most eight turns each, and one more round for any facet that comes back empty), billed to your account.

## How it works

- `PAGES` holds the sources. `searchPages`, `readPage` and `noteClaim` are the researchers' tools.
- `checkClaim` is the claim check: a quote in the page, and numbers that the quote supports.
- `investigate` plans the facets, runs one researcher per facet (two at a time), reviews them and re-runs the facets with no verified claim.
- `report` writes only verified claims, each with its page.
- Teaching version with a harness, forged tools and a knowledge graph: the research society showcase in the Omega docs.

## Make it yours

- Replace `PAGES` with pages you fetched yourself and change the question.
- Tighten `checkClaim`, for example require the claim's units to appear in the quote.

After a change, run the test and record the demo again:

```bash
omega hub check research-society --record
```
