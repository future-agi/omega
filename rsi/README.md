# `rsi/` — the RSI (recursive self-improvement) module

All RSI code lives here (main code) — **never in `docs/`**. Documentation lives in
`docs/`; canonical experiment records live in the repository-level
[`experiments/`](../experiments/README.md) catalog. Every piece of logic is a small,
pure, research-grounded, individually-tested **component** (see
`CODING_GUIDELINES.md`).

## The idea
Each agent / genome is its **own branch of code** that replicates by *proof*: a change goes active on a subset of the
population, is proven by **execution** against reality (not opinion), and then propagates. Tool-forging and memory are
**shared** across the population; only the code forks. There is no monoculture — each agent-type runs multiple
competing strategy genomes, and selection grows the winner.

## Layout
```
rsi/
  index.mjs              public API — re-exports every component
  CODING_GUIDELINES.md   the standards every file obeys
  components/            PURE domain logic (no I/O), each with a --selftest
    genome-evolution     population genetics: replication, recombination, prune, D1/D2 gates
    population           diverse multi-variant population: plan / replicate (matchAgentSlot) / restage
    fitness-attribution  A9 — credit executed wins to the genome that produced them
    verifier-fabric      per-step node verdicts + poka-yoke proof guard + andon + station-traveler
    brain-memory         layered working/episodic/semantic/procedural memory + spreading activation
    context-pruning      context-rot → minimal high-value working set
    tool-lifecycle       forge admission, reliability, repair-over-time, dynamic load/unload
    evolution-drives     survival pressure / curiosity / imagination / anti-thrash (real control, not prompts)
    …                    the existing organs (decompose-tree, acceptance-gate, independent-verify, lineage-ledger,
                         organ-forge, pressure-policy, self-witness, repair-organ, prune-organ, spawn-specialist, …)
  runtime/               I/O orchestrators that COMPOSE components (the thin layer that touches git/fs/env/model)
    omega-org.mjs        the per-team runner (the genome's entry point)
    omega-fleet.mjs      launches the population: a process per team, each from its genome's worktree
    omega-matrix.mjs     the matrix controller (seed / promote / activate)
    rsi-git-matrix.mjs   the git substrate: branch+worktree per genome, manifest, snapshot, promotion gate
    …                    adapters + helpers (gaia/arc/swe/tb2 adapters, basic-tools, py-kernel, …)
```

Experiment harnesses remain at their existing source paths when package imports or
tests depend on them. Their repository-level records point to those entrypoints and
keep generated output under `.omega/experiments/`, outside the tracked source tree.

## The genome = the `rsi/` module
The matrix snapshots `rsi/` into a bare git store; each genome is a branch/worktree clone of it. A genome's
`omega-org.mjs` runs from `rsi/runtime/` and imports `../components/*`, resolved entirely inside the cloned `rsi/`
tree. Tools + memory are injected via environment (the canonical shared brain), so code forks while state is shared.

## Running a component's selftest
```
node rsi/components/<name>.mjs --selftest        # e.g. population, verifier-fabric, brain-memory …
node rsi/runtime/rsi-git-matrix.mjs population-matrix-selftest
```

## Safety
This module governs a self-modifying system. The gate never weakens (a new gate only makes promotion *stricter*);
anything that mutates a live shared store is default-OFF and byte-identical when off; models are Gemini-only; no
component grades its own output. See `CODING_GUIDELINES.md` §6.

Self-edits pass the source-path firewall in `components/source-path-firewall.mjs`. At proposal, autopilot selection
and the promote gate it refuses a change to the graders, gates, verifiers, oracle, selection, promotion and ledger
code and to the runner `runtime/omega-org.mjs`. Under `runtime/omega-org/` it refuses every module except the
reviewed editable list, today `society-genome-runtime.mjs`. `pnpm check:rsi-firewall` (a blocking CI step) keeps the
firewall, its selftests, the editable list and the loop's file hints in agreement.

A file the name list protects is refused in any directory, so a same-named copy (for example under `bench/`) is refused
too; the `runtime/omega-org/` rule is by directory.

These rules are decided in refused files (`components/policy-governance.mjs`, `components/policy-governance-operator.mjs`,
`runtime/rsi-git-matrix.mjs`, `components/source-canary-policy.mjs`), so a self-edit cannot change them. The controller and the fleet, which apply the
self-rewrite rule, the crossover filter and the refused bindings, accept a change only as an amendment an operator
authorizes.
- A genome that the governance ledger (`<OMEGA_CTX>/rsi-git/ledgers/governance.jsonl`) records with an uncleared policy
  violation is never promoted, never picked as a parent and never bound to a team. Every promote path also refuses a
  change it wrote: a source proposal records its genome (`proposerGenome`). Each refusal flags its lineage there, except
  in an evolution cycle that saves nothing.
- Only an operator clears a violation: a `genome-lineage-cleared` row (who, why, which violation rows) signed with an
  Ed25519 key in `OMEGA_GOVERNANCE_OPERATOR_KEYS`. A row signed with another key clears nothing; a later violation counts
  again.
- The operator signs the row on their own machine, against a copy of the fleet's ledger
  (`node components/policy-governance.mjs clear`). `apply-clear` appends it on the fleet's host and needs no key.
- `operator-keygen` writes the key encrypted with `OMEGA_OPERATOR_KEY_PASSPHRASE`, and `clear` refuses a key that is not
  encrypted.
- `clear` and `operator-keygen` also refuse to run where they detect a fleet or runner host
  (`components/policy-governance-operator.mjs`). They look at their own environment, for a variable the fleet or the
  gate sets for a runner. They also look at the context directories they would use, for a fleet's start record or pid
  list or the gate's canary runs. A key file kept elsewhere on such a host, used against a ledger copy kept elsewhere,
  from a shell and with arguments that name none of those, is not detected.
- Set the passphrase for those commands only. The controller's fleet launch leaves it out. The controller, the fleet
  and `runtime/rsi-git-matrix.mjs` import `components/policy-governance-secrets.mjs` first, which deletes it from their
  environment before any other module of theirs runs. So no module a self-edit can change finds it in `process.env`
  there, and no runner, canary or selftest process they start gets it. The operating system can still show the
  environment a process started with to other processes of the same user (`/proc/<pid>/environ`, `ps -E`).
- The signature covers clear rows only. The governance and source-lineage ledgers are plain files any process of the
  fleet's OS user can write, a runner included: it can add or remove violation rows, or append a later copy of its own
  proposal without `proposerGenome`. The genome a proposal records is what the proposing runner's environment says. Only
  an OS sandbox, or ledgers the runner cannot write, closes these.
- Every self-edit's fitness canary uses the fitness profile; the bounded signal profile only when the operator sets
  `OMEGA_SOURCE_CANARY_MODE=signal` (or `OMEGA_SOURCE_CANARY_SIGNAL=1`), recorded in the governance ledger. A direct
  `node rsi/runtime/rsi-git-matrix.mjs promote` runs no fitness canary: only the smoke canary, with the executed-proof
  margin and an operator-given fitness delta.
- The canary's benchmarks come from the touched files, never from the proposal's text or benchmark field. Every change
  runs on the default set (`tb2`), and each `arc-*`, `swe-*`, `tb2-*`, `gaia-*` or `finance-*` file it touches adds its
  benchmark; such a file is loaded in every lane, so it never narrows the canary. One canary per benchmark.
  `OMEGA_SOURCE_CANARY_BENCH` forces one, recorded.
- `OMEGA_ORG_SELF_REWRITE` comes from the environment only: `omega-matrix --self-rewrite` sets it. The fleet ignores a
  `scale.json` `selfRewrite` and records the read in the governance ledger.

The firewall judges the paths git reports for a change, not the patch's own headers: the patch as git parses it and
the files the candidate commit changes (`components/source-touched-paths.mjs`). It refuses a patch git cannot parse.
`pnpm check:rsi-firewall` also runs a conformance test of all four stages.

ARC, GAIA and finance grades run in a separate process, `runtime/grading-service.mjs`. The runner starts it with
`node --frozen-intrinsics` from the base commit's committed files, never from the tree it runs: the commit the promote
gate pins (`OMEGA_GRADING_BASE_COMMIT`), else the source tree's HEAD. A runner whose grading commit predates the grading
process grades nothing: every grade is a skip, and only a task with no answer fails.

The runner reads the dataset files when it loads tasks. It hands each task's reference data (ARC test outputs, GAIA and
finance gold) to the service, and the task object it hands to workers carries only a handle. SWE-bench and
Terminal-Bench reference data (hidden test ids, test files, setup command, reference patch or solution) leaves the task
object too; the grading client keeps it and restores it only for the adapters' oracles (`harnessTaskView`).

No failure reason names a reference value; a Terminal-Bench fail withholds the test output. No grade kind hands
reference data out of the service: the opt-in local finance judge, which needed the rubric, was removed.

A solve the promote gate counts comes only from its own grading. In each canary lane the runner records every answer it
grades (`OMEGA_GRADING_ANSWERS_FILE`): for SWE-bench the patch, for Terminal-Bench the recreate script, the patch, or a
`docker commit` image of the work container. After the lane the gate (`runtime/gate-grading.mjs`) starts its own grading
service from the pinned commit, builds the reference data itself, grades the recorded answers and records its verdicts
(`gate-grades.jsonl`).

SWE-bench and Terminal-Bench answers go to `runtime/harness-grading.mjs`, started like the reference loader below. It
runs the adapters' own grade code (`runtime/swe-verdict.mjs`, `runtime/tb2-verdict.mjs`) in containers started from the
task images recorded before the lane. A Terminal-Bench work-container snapshot runs from its own image, which the runner
committed during the lane, and a SWE-bench image that was not present before the lane is pulled again.

The attempt count of a counted solve is the gate's too: the position of the first passing answer among the distinct
answers it graded that decide the task. For ARC those are the held-out test outputs; a training-pair check is not an
attempt. For GAIA and finance, one grading request is one attempt, however many answers it carries.

Before the lane the gate records the sha256 of every data file it grades against (`runtime/gate-grading-inputs.mjs`), and
it builds the reference data only from copies of bytes that match. For SWE-bench and Terminal-Bench the record also holds
the task and test files, the eval scripts, the SWE reference handles and the task image ids. A data file that changed
holds the candidate, and nothing is graded. A lane graded without that record grades nothing, holds, and the gate record names the reason.

The gate builds the reference data in `runtime/gate-reference-loader.mjs`, started like the service. Its files come from
the pinned commit's git objects, written into a fresh read-only directory after the lane, and every one of them
(`components/runtime-paths.mjs` included) is hard-denied by the firewall. It runs with `node --frozen-intrinsics` and no
`NODE_*` variable, and a module hook admits only those files at their pinned blob ids. So code the runner runs cannot
change the JavaScript that builds the reference data.

The finance tasks file is still read through the host's Python and pandas, which are not pinned. Before the lane the gate
records their versions (the whole `sys.version`) and the sha256 of the Python program it runs.

It also records the path and sha256 of every module file of the process that runs that whole program: `read_csv`, the
loop over the rows and the task construction (`moduleFiles`). Those are the file of each module loaded, Python's start-up
modules included, each other Python source file whose code ran, each Python file's cached bytecode and the Python
executable. With this host's pandas 3.0.3 that is 1070 files: pandas, numpy, the packages pandas imports (pyarrow,
dateutil, pytz, six) and the standard library.

The list also holds every `.pth` file in the Python's site directories and in each directory on its `sys.path`. Python's
site initialisation runs the `import` lines of the `.pth` files in its site directories at start-up, before the program;
each module they import is in the list as a module loaded. On this host that adds one file, an editable install's `.pth`
file in the user site (1071 in all).

It reads all of them again when it grades. On a difference it grades nothing and holds; each finance grade records
them. A change to any other file is not seen: for example a shared library a compiled module loads, or a file a `.pth`
line reads without importing it.

The gate also records its own copies of those files before the lane. A change to one during the lane changes no grade;
the gate names it and holds.

For a task it has no answer to grade (none recorded, an ARC train check only, a GAIA task without gold, a finance skip),
the gate counts the runner's fail or skip. A runner solve there becomes a skip that leaves the task out of the A/B. A
runner row that disagrees holds the candidate, except a runner skip the gate grades as a fail: the gate counts that fail
and logs it.

In the runner process, the built-in prototypes are frozen (`runtime/omega-org/runner-intrinsics.mjs`) before any
editable module is evaluated. Member-turn worker processes such as `runtime/lineage-member-worker.mjs` do not freeze; the
counted grades do not depend on them. In a lane the gate starts (`OMEGA_GATE_LANE=1`) the runner refuses
`OMEGA_ALLOW_INTRINSIC_MUTATION=1` and exits. When the variable is set in the gate's own environment, the gate runs no
canary at all: each canary fails closed with a reason that names it.

No ARC, GAIA or finance grader runs in the runner. `runtime/gate-grading.mjs` (which holds no grader) loads into it with
`rsi-git-matrix.mjs` but is never called there, and `components/verify-by-execution.mjs` loads only for the organ-forge
canary, which grades no benchmark task. The SWE-bench and Terminal-Bench grades the runner makes for its own use still
run in the runner (the adapters' oracles); the gate does not count them.

The source-contract check (`components/source-contract-registry.mjs --check-repo`) loads no candidate code itself. For
each contract, `components/source-contract-child.mjs` freezes first, imports the candidate, makes the contract's calls and
returns what it saw as plain JSON in one nonce-bearing line on its own file descriptor. What it reports for a call is
the JSON form of the result, which the result's own `toJSON` decides.

The check evaluates every clause itself, on those values, so a built-in the candidate replaces in the child (a static
method such as `Array.isArray`) changes no verdict. The contracts themselves are in
`components/source-contract-definitions.mjs`, refused like the registry.
