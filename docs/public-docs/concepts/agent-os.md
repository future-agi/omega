# The runtime's operating-system layer
<!-- page: type=concept status=ready -->

The runtime's operating-system layer is the set of kernels that give agents what an operating system gives programs. It has a process table with budgets and trees, a team scheduler, model providers that fail over with health on a device registry, machines and sandboxes per tenant, a secret broker, and ledgers of what was checked and decided.

```mermaid title="The runtime's kernels, and what connects them"
flowchart TD
  H["`createHarnessOs`"] --> P[Process table]
  H --> R[Reality harness]
  H --> L[(Promotion ledger)]
  H --> A[(Artifact store)]
  H --> S[Society scheduler]
  H --> B[Managed sandboxes]
  R -->|receipts| L
  B -->|"hibernation snapshots"| A
  K[Secret broker] -->|"one key, one command"| B
  N[Machine plane] -.->|"machines to run on"| B
  D[Device registry] -.-> F[Provider failover]
  T[Syscall table] --> U[(Audit ledger)]
  class L,U ok
  class N,D,F,T,K muted
```

## When to use

- **Agents run unattended and someone must see what each is doing and spending:** the process table. See [How it works](#how-it-works) and [Runtime kernels](../components/harness-os-kernels.md).
- **A model outage must not end the task:** provider failover. See [Runtime kernels](../components/harness-os-kernels.md).
- **A secret must reach one command and no log:** the secret broker. See [Platform guards](../production/platform-guards.md).
- **Afterwards, someone must check what was verified and who decided:** see [Receipts and evidence](receipts-and-evidence.md).

## When not to use

- **One tool loop that answers one request:** use [`runAgent`](../components/agents.md). None of these kernels are needed.
- **You want the whole layer booted with safe defaults:** start with [the governed runtime](governed-runtime.md) and `defineHarness`, not the kernels one by one.

## Why it exists

A single tool loop needs none of this. A team that works unattended does:

- Someone must know which agents are running, what each has spent, and how to stop all of them at once.
- A model outage must not end the task.
- A tenant's code must not run on another tenant's machine.
- A secret must reach one command and no log.
- Afterwards, someone must be able to check what was verified and who decided.

Other frameworks draw the same comparison: AG2's README calls AG2 an "Open-Source AgentOS for AI Agents" ([ag2ai/ag2](https://github.com/ag2ai/ag2), checked 2026-09-27). What distinguishes Omega's layer is what its records hold: a process killed on its budget with the dimension that broke it, a receipt from a check the agent did not run, and a hash-chained promotion decision that cites it. Each part is also a library you can use on its own.

## How it works

`createHarnessOs(options)` composes the kernels with fail-closed defaults and returns one object; `defineHarness` boots it for you. With `rootDir`, each part writes its state as it changes and the next boot on that directory reads it back. The parts:

| Part | What it keeps | Page |
| --- | --- | --- |
| Process table (`processes`) | Every agent process: identity, parent, budget, spend, status and ordered events | [Runtime kernels](../components/harness-os-kernels.md#a-process-tree-under-budget) |
| Reality harness (`reality`) | The oracles that check results and write receipts; a command oracle is registered at boot | [Release gates](../production/release-gates.md#realityoracleinput) |
| Promotion ledger (`promotion`) | Every promotion and rollback decision, hash-chained | [Checks, promotion and rollback](../components/harness-os-kernels.md#checks-promotion-and-rollback) |
| Artifact store (`artifacts`) | Files addressed by their SHA-256 | [The artifact store](../integrations/tools/built-in-toolkit.md#the-artifact-store) |
| Society scheduler (`society(id)`) | A team's roster, assignments, commitments and messages | [The society scheduler](../components/harness-os-kernels.md#the-society-scheduler) |
| Managed sandboxes (`managedSandbox`) | Named, metered workspaces that hibernate and resume | [Managed sandboxes](../components/harness-os-kernels.md#managed-sandboxes-and-the-secret-broker) |
| Memory event log, work queue, realtime rooms | Memory events, queued work, room state | [Governed processes](../orchestration/governed-processes.md) |

One call boots them, and a second boot on the same directory finds each part's state:

<!-- include: examples/docs/gaps/gap-os/concept/harness-os.ts#L10-L44 -->
```ts
export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-os-"));
  try {
    const os = createHarnessOs({ rootDir }); // (1)
    os.processes.spawn({ id: "fixer", identity: { role: "coder" }, budget: { maxCostUsd: 0.5 } });
    os.processes.start("fixer");
    const check = ["node", "-e", "process.exit(0)"];
    const subject = { kind: "release", id: "web@2.5.0", metadata: { command: check } };
    const contract = os.contracts.createGroundTruthContract({
      subjectKind: "release",
      requiredTrustTier: "strong",
      allowedOracleKinds: ["execution"]
    });
    const receipt = await os.reality.verify({ subject, contract }); // (2)
    const producer = { id: "fixer" };
    const decision = os.promotion.decide({ subject, producer, receipts: [receipt], contract });
    const patch = await os.artifacts!.put("diff --git a/app.js\n", { kind: "file" }); // (3)
    os.society("launch").spawn({ process: { id: "fixer", kind: "agent" }, role: "coder" });
    console.log(`receipt ${receipt.status}, decision ${decision.decision}`);
    console.log(`patch stored as ${patch.sha256?.slice(0, 12)}`);
    os.close();

    const rebooted = createHarnessOs({ rootDir }); // (4)
    const planes = ["processes", "promotions", "artifacts"] as const;
    for (const plane of planes) {
      const { summary } = await rebooted.osStateSources[plane]();
      console.log(`${plane}: ${JSON.stringify(summary)}`);
    }
    console.log(`society ledger: ${rebooted.societyLedger("launch").length} event(s)`);
    rebooted.close();
    return { receipt, decision, patch };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. Every part persists under this directory.
2. The built-in command oracle runs the command named in the subject's metadata.
3. Only possible with `rootDir`: without it there is no artifact store.
4. A new runtime on the same directory: the process row, the decision, the artifact and the society's ledger are all there.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-os/concept/harness-os.ts -->
```text
receipt passed, decision promote
patch stored as be212110919a
processes: {"processes":1,"running":1,"stopped":0}
promotions: {"decisions":1,"promoted":1,"rejected":0}
artifacts: {"artifacts":1,"totalBytes":20,"available":true}
society ledger: 1 event(s)
```

The process is still `running` after the reboot: the table remembers it, and nothing restarts it. Other parts stand beside the composition root and take its pieces as inputs: provider failover and the device registry, the machine plane, the syscall table and its audit ledger, the platform guards, the remote-control contract and the GitHub App provider.

<details><summary>Source</summary>

`packages/core/src/harness-os/runtime/create-harness-os.ts:280-293`, `packages/core/src/harness-os/runtime/create-harness-os.ts:384-385`, `packages/core/src/harness-os/runtime/types.ts:453-550`, `packages/core/src/harness-os/sdk/define-harness.ts:75`.

</details>

## Where you meet it

- [Runtime kernels](../components/harness-os-kernels.md) and [their options](../components/harness-os-kernels-options.md): each kernel on its own, with tested examples.
- [The governed runtime](governed-runtime.md) and [Governed processes](../orchestration/governed-processes.md): `defineHarness`, agent processes, governed commands and graduation.
- [Receipts and evidence](receipts-and-evidence.md): what a receipt proves and the rules a promotion decision applies.
- [Governance and audit](../production/governance-and-audit.md) and [Audit every tool call](../how-to/tools/audit-every-tool-call.md): the syscall table and the audit ledger.
- [Platform guards](../production/platform-guards.md): declined writes, network advisories, redaction and the ledger's length anchor.
- [Run several nodes with tenant leases](../deploy/multinode.md): the lease plane that pins a tenant to one node.
- [Remote control and GitHub access](../deploy/remote-control-and-github.md) and [Portable artifacts and typed clients](../deploy/portable-artifacts-and-clients.md).
- [MCP servers](../integrations/tools/mcp-options.md#bridge-intake-and-activation): the bridge intake and activation receipts for MCP tools.

## Terms

- [Governed runtime](../reference/glossary.md#governed-runtime)
- [Agent process](../reference/glossary.md#agent-process)
- [Receipt](../reference/glossary.md#receipt)
- [Promotion decision](../reference/glossary.md#promotion-decision)
- [Sandbox](../reference/glossary.md#sandbox)
- [Society](../reference/glossary.md#society)

## Next steps

<!-- cards -->
- [Runtime kernels](../components/harness-os-kernels.md): a process tree under budget, provider failover, machines and managed sandboxes.
- [Platform guards](../production/platform-guards.md): the checks that hold after one tool call is over.
- [Multi-agent patterns](multi-agent-patterns.md): the teams these kernels keep in order.
<!-- /cards -->
