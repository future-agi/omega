# RSI module — coding guidelines

These are the standards every file in `rsi/` obeys. They exist so a stranger (or a future agent) can read one
component, trust it, and reuse it without reading the whole codebase. They encode two hard rules —
**"make components, don't hardcode"** and **"every module deep + research-grounded, never a thin prompt"** — as
mechanics.

## 1. Components, not monoliths
- One file = one cohesive responsibility, named for what it does (`population.mjs`, `verifier-fabric.mjs`).
- Pure **domain logic** lives in components. **I/O** (git, fs, network, env, the model) lives in the thin runner/
  substrate that *calls* components. A component must not read `process.env`, touch the filesystem, call a model, or
  use the wall clock — callers pass everything in. (Determinism is a feature: it makes selftests real.)
- If a function is >~40 lines or mixes two concerns, split it.

## 2. Deep + research-grounded (no thin wrappers)
- Every component opens with a `// RESEARCH:` block naming the actual grounding: a principle from nature/the brain/
  human organizations, the **math/algorithm** (not a vibe), and prior work (≈1920→today). A "drive" or "verifier"
  that only appends text to a prompt is rejected — it must compute a real decision/score that changes control flow.
- Prefer a named, defensible algorithm (BM25, Wilson interval, Shannon entropy, Bayes factor, knapsack) over an ad-hoc
  heuristic, and say which one.

## 3. Fail-closed, execution-grounded
- Verification and gates default to **HOLD/blocked** when evidence is missing. Success may only be asserted from an
  EXECUTED check that passed — never from the model's own opinion of its work.
- Selection/promotion must be **sample-aware** (a 1/1 result is not a 90/100 result): use a lower confidence bound,
  not a point estimate, before acting on a win.

## 4. Every component ships a selftest
- A `runXSelftest()` that prints `[x-selftest] N pass / M fail` and a `--selftest` CLI guard
  (`if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest"))`).
- Tests are **discriminating** (assert the boundary, not just a happy path) and **deterministic** (no clock/random/
  network — identical output every run). A behavior with no test does not exist.

## 5. Style
- ES modules (`.mjs`), `node:` builtins only — no third-party deps in a component.
- Named exports (no default export) so the public API is explicit and tree-shakeable.
- No silent truncation/caps: if you bound something (top-N, a budget, a window), **return what was dropped** so a
  caller can see it. Silent loss reads as "covered everything" when it didn't.
- Comments explain *why* (the research, the invariant), not *what* the next line literally does.

## 6. Safety invariants (this module governs a self-modifying system)
- A change that touches the oracle/gate/gold answer-key is **never weakened** — a new gate can only make promotion
  *stricter* (a conjunction onto the existing one), never looser.
- Default-OFF for anything that mutates a live shared store; **byte-identical behavior when off**.
- Models are **Gemini-only** (house rule). Never wire a non-Gemini provider into a live path.
- No organ writes its own success criterion (niche-construction firewall): the thing that *produces* a result never
  also *grades* it.

## 7. Proof before "done"
- "Done" = a selftest (or, for live behavior, an executed run) demonstrates it — not a passing self-judgment.
- When you bound coverage or defer a step, `log()`/document it; never let a deferral read as completion.
