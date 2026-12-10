# Harness OS - tool + skill + memory view + graduation (8A.5 + §3)

The proof for the remaining Phase-8 SDK surfaces and the one-file -> daemon-managed **graduation**
contract. One file, all governed, over the same kernels the raw runtime uses.

## What it shows

1. **`defineMemoryView`** - a read-only, deterministic projection over `os.memory`. An unverified
   `claim` is hidden by default (fail-closed); only a promoted fact is durable truth.
2. **`defineTool`** - a *governed* tool. `call()` is **refused** (`tool_not_admitted`) before admission;
   `admit()` runs **real** probes (the tool `source` is materialized to `$OMEGA_TOOL` and measured by a
   real subprocess) WITH vs WITHOUT the tool through the **one promotion ledger**. Only a measured
   capability gain promotes.
3. **`defineSkill`** - a skill signed with the configured HMAC key and verified through the supply-chain
   gate (`createHmacSkillVerifier` / `verifyOmegaSkillArtifact`).
4. **Graduation** - `agent.graduate({ accountId, toolGrants, skillGrants })` maps the one-file agent into
   a `ManagedAgentSpecInput` (admitted tool -> `allowedTools`, admitted skill -> `allowedSkills`), which
   `createManagedAgentSpec` validates and normalizes, retaining admitted grants. Storage and execution
   are separate hosted integrations, not exercised by this example.

## Run

```sh
pnpm --filter '@omega/core...' build  # core and dependency dist, after pnpm install --frozen-lockfile
node examples/harness-os-tool-skill-memory/index.mjs
```

Exits `0` on success and prints `OK`; exits non-zero (prints `FAIL`) on any fail-closed breach
(a tool that wasn't refused before admission, a non-promote decision, an unverified skill, a leaked
unverified memory claim, or grants that didn't land in the managed spec).
