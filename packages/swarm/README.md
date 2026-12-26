# `@omega/swarm`

Standalone, open-source (Apache-2.0), zero-external-dependency hyperscale fractal swarm
orchestration framework for Node 22+ TypeScript/ESM.

## Core Capabilities

- **Fractal Holonic Swarm Engine (`FractalSwarmEngine`)**: Bounded branching (`k = 8..16`),
  compact columnar intrusive-tree storage scaling cleanly from **1 -> 1,000 -> 10,000 ->
  100,000 -> 1,000,000 nodes**, O(1) root rollup telemetry, dynamic `expand()`, `scale()`,
  `prune()`, `hibernate()`, `resume()`, `halt()`, and durable append-only `EventStore`
  (`InMemoryEventStore` / `NdjsonFileEventStore`) with deterministic checkpoint replay.
- **Hierarchical Atomic BigInt Budget Ledger (`HierarchicalBudgetLedger`)**: Micro-USD
  (`bigint`) tree sub-leases guaranteeing `$0.000000` overshoot under concurrent reservations
  with automatic unused-headroom return.
- **Scoped Per-Squad `#seq` Message Board (`ScopedMessageBoard`)**: Isolated
  `board/<swarmId>/<scopeNodeId>` feeds with `@mention` wakeup routing, status badges
  (`[done]`, `[VERIFIED PASS]`, `[HITL]`, `[blocked]`, `[handover]`), cursor reads, and
  live subscriptions.
- **Semantic File-Lease Broker (`FileLeaseBroker`)**: Exclusive/shared-read path and symbol
  conflict prevention plus speculative merge-wave planning.
- **Universal Shared Swarm Drive (`SwarmDrive`)**: Versioned CAS documents (`SWARM.md`,
  `AGENTS.md`), immutable content-addressed SHA-256 artifacts, Proof Packs, and portable
  cross-machine sync snapshots.
- **Mandatory Blind Verifier (`ProofVerifier`)**: Enforces `writerNodeId !== verifierNodeId`,
  fail-closed `decideSwarmAcceptance` (`verified` | `abstain-accept` | `keep-trying` |
  `failed`), SHA-256 tamper-evident sealing, optional HMAC signing, and auto-merge policy gating.
- **Code-Mode Executor, Virtual Output Filter & Living Memory (`SwarmCodeModeExecutor`,
  `VirtualToolOutputFilter`, `SwarmMemory`)**: Batched tool pipelines, high-signal diagnostic
  compression, and cross-run episodic/semantic/procedural learning.
- **Declarative Org Blueprints (`OrgBlueprintRegistry`)**: Departments -> Squads -> Roles ->
  Model Tier -> Compute Placement -> Budget Share -> Memory Scope -> MCP Tools, shipping with
  4 built-in templates (`engineering-swarm`, `security-audit-swarm`, `pr-autofix-fleet`,
  `hyperscale-map-reduce`).
- **Universal Run-Anywhere Compute Mesh (`ComputeFabric`, `OmegaNodeDaemon`)**: Kubernetes-style
  placement affinity (`arm64`/`amd64`, `darwin`/`linux`/`windows`, `shared-with-parent`/
  `shared-pool`/`dedicated`), 8 built-in providers (`LocalWorktree`, `SharedHost`,
  `DockerGvisor`, `RemoteNode`, `E2B`, `Daytona`, `Modal`, `Kubernetes`), and standalone
  `OmegaNodeDaemon` with HMAC-signed join tokens.
- **Server-Aggregated 3-Zoom Projections (`SwarmProjectionEngine`)**: O(visible) Zoom 0
  Command Bar, Zoom 1 Lazy Org Tree, and Zoom 2 Scoped Squad Board.
- **Native Omega Framework Bridge (`omega-bridge.ts`)**: Pure structural adapters elevating
  `@omega/core` (`SocietyTree`, `SandboxProvider`, `verification-gate.ts`) and `@omega/memory`
  without introducing runtime coupling.
