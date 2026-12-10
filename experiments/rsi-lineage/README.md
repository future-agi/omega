# RSI lineage consolidation

## Decision

Earlier experimental RSI branches were consolidated into this tree; generated
brain/mesh/governance state is excluded. The consolidation compared patches and
trees rather than relying on merge ancestry, because a squash merge leaves no
direct ancestor link to the branches it absorbed.

## Excluded generated state

Mutable run output such as `rsi/runtime/omega-brain/**`,
`rsi/runtime/omega-org.mesh.json` and `rsi/runtime/governance-feedback.md` is not
source and must not be committed.

## Verification

- `rsi/components/memory-transfer-filter.test.mjs` covers the memory-transfer
  behavior carried over in the consolidation.
- `scripts/check-omega-org-modularity.mjs` checks the omega-org composition root
  and its runtime modules.
