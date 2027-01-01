# Production checklist
<!-- page: type=how-to status=ready backed-by=examples/docs/production/checklist/deployment-check.ts applies-to=sdk,cli -->

Check each item below before an agent serves real users: every row names the page that shows how, and the test or command that proves it works.

## When to use

- **Before an agent serves real users.** Walk the rows top to bottom ([Steps](#steps)).
- **Reviewing someone else's deployment.** Each row names the test that proves it ([Check that it works](#check-that-it-works)).
- **After a release that changed tools or models.** Re-check the rows it touched ([Ship to production](../tutorials/ship-to-production.md)).

## When not to use

- **Learning one control in depth.** Read its page, such as [Cost and budgets](cost-and-budgets.md) or [Security](security.md).
- **A prototype on your own machine.** Start with the [Quickstart](../get-started/quickstart.md).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root. The tests named below run with `node scripts/docs/run-snippets.mjs --only <directory>`, or `node --test <file>` for a cookbook test.
- Read [Security](security.md) first: it is the threat model behind most of these items.

## Steps

<!-- steps -->
### Cap what a run can spend and do

| Check | How | Proof |
| --- | --- | --- |
| Every run has a spend budget, priced for your vendor | `spendBudget: { maxRunUsd, priceTable }` ([Cost and budgets](cost-and-budgets.md)) | `examples/docs/get-started/options/omega-spend-budget-policy/what-happens.test.ts`; `examples/cookbook/09-budget-capped-agent/index.test.mjs` |
| Runs have a turn limit you chose | `maxTurns` ([Agent options](../components/agents-options.md#turn-limits-maxturns-and-unboundedturns)) | `examples/docs/components/agents/options/run-agent-options/max-turns.test.ts` |

### Decide which calls need a person or a rule

| Check | How | Proof |
| --- | --- | --- |
| Every tool that writes, sends or deletes is annotated | `annotations: { risk, destructive }` ([Tools](../components/tools-options.md#approval-risk-destructive-approval-and-permissions)) | `examples/docs/production/security/smallest-example.test.ts` |
| Risky calls reach a person, or are refused | `approveTool`, `approvalRiskThreshold` ([Approvals](../components/approvals-and-hitl.md)) | `examples/cookbook/12-approval-gated-ops-agent/index.test.mjs` |
| Rules that depend on arguments or the user run before the call | `preActionAuthorizer` ([Security: guardrails](security-guardrails.md#guardrails)) | `examples/docs/production/security/guardrails.test.ts` |
| Requests and answers that must not carry credentials or personal data are checked | A guardrail with `secretsCheck()` or `piiCheck()` ([Security: guardrails](security-guardrails.md#guardrails)) | `examples/docs/production/security/guardrail-checks.test.ts` |
| Each agent holds only the capabilities its job needs | `syscallTable` with `capabilitySet` ([Governance and audit](governance-and-audit.md#capabilities)) | `examples/docs/production/governance-and-audit/capability-sets.test.ts` |

### Keep what must survive a restart

| Check | How | Proof |
| --- | --- | --- |
| Pending approvals and grants are stored on disk | A file-backed approval inbox ([Durable requests and grants](../components/approvals-and-hitl-durable.md#durable-requests-and-grants)) | `examples/docs/components/approvals-and-hitl/durable-inbox.test.ts`; `examples/cookbook/13-durable-approval-inbox/index.test.mjs` |
| Run records and workflow checkpoints are written to a store | Run records and checkpoints ([Durable runs](../orchestration/durable-runs.md), [Workflows](../orchestration/workflows.md)) | `examples/cookbook/39-crash-safe-workflow/index.test.mjs` |
| Memory is kept in a store outside the process | A file or database backend ([Stores](../memory/stores.md)); terminal chat history uses TrajectDB | `node scripts/docs/run-snippets.mjs --only memory/stores` |

### Contain commands and secrets

| Check | How | Proof |
| --- | --- | --- |
| Commands run in the sandbox posture you chose | `inheritEnv: false`, `confineShell`, or Docker with `network: "none"` ([Sandbox](../components/sandbox.md#choosing-a-posture)) | `examples/docs/components/sandbox/describe-confinement.test.ts`; `describeConfinement()` on your host |
| MCP servers get only the variables they need | `McpStdioClient({ env })` ([Security: secrets](security.md#secrets)) | `examples/docs/production/security/mcp-env.test.ts` |
| Project tool results to remove fields you do not want the model to receive | `projectResultForModel` ([Security: secrets](security.md#secrets)) | `examples/docs/production/security/tool-output.test.ts` |
| Memory writes are screened | `createMemoryWriteGate()` ([Write guards](../memory/write-guards.md)) | `examples/cookbook/22-secret-safe-memory-writer/index.test.mjs` |

### See and audit what happened

| Check | How | Proof |
| --- | --- | --- |
| Traces are exported, and evals can still read them | An exporter beside an in-memory or file sink ([Observability](observability.md#keep-trace-judges-working)) | `examples/docs/production/observability/trace-judges.test.ts` |
| Only allowlisted attributes leave the process | The default `attributeAllowlist` ([What leaves the process](observability.md#what-leaves-the-process)) | `examples/docs/production/observability/what-leaves.test.ts` |
| The audit ledger is keyed, and verified | `FileOmegaAuditLogStore(file, key)`, `verifyChain()` ([The audit ledger](governance-and-audit.md#the-audit-ledger)) | `examples/docs/production/governance-and-audit/tamper.test.ts`; `omega audit logs list --store <file> --decision deny` |

### Gate releases and check the deployment

| Check | How | Proof |
| --- | --- | --- |
| An eval suite gates every release in CI | `omega eval` and `omega release` ([Evals](evals.md), [Release gates](release-gates.md)) | `examples/cookbook/54-ci-release-gate/index.test.mjs` |
| The deployed endpoint answers its health check | `omega deployment check --endpoint <url> --expected-status 200` ([Check a deployment](../how-to/production/check-a-deployment.md)) | The next section |
| Node, vendor connections and MCP servers are set up where you deploy | `omega doctor` ([CLI](../get-started/cli.md)) | Its report: one line per check, with the fix for each problem |
<!-- /steps -->

## Check that it works

Run the deployment check against your own health URL. It exits 0 when the endpoint answers as expected and 1 otherwise, so it can gate a pipeline:

```text title="Not run by CI: your deployment"
node packages/cli/dist/index.js deployment check --endpoint https://agents.example.com/health --expected-status 200 --id support-api
```

CI runs the same check against a stand-in endpoint, first healthy and then answering 503:

<!-- verified-by: examples/docs/production/checklist/deployment-check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/checklist/deployment-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/checklist/deployment-check.ts -->
```text
healthy: Deployment ready: Deployment target support-api is ready (200). (exit 0)
failing: Deployment not ready: Deployment target support-api responded but missed health expectations (503). (exit 1)
```

Add `--json` to get the evidence as JSON, or `--out <file>` to write it for a release record.

## If something goes wrong

- `omega release create --deployment-endpoint <url>` records an unprobed, `planned` target: write the check's `--json` output to a file, and pass it to `omega release create` with `--deployment-target`.
- [Deploy](../help/troubleshooting/deploy.md): a health check that fails, or a server that does not start.
- [Evals and releases](../help/troubleshooting/evals-and-releases.md): a release gate that blocks.

## Related

<!-- cards -->
- [Security](security.md): the threat model behind these checks.
- [Governance and audit](governance-and-audit.md): capabilities and the ledger.
- [Observability](observability.md): traces, export and what leaves the process.
- [Self-hosting](../deploy/self-hosting.md): run Omega on your own machines.
<!-- /cards -->
