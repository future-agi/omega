# Check a deployment
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp1/check-a-deployment/check.test.ts applies-to=cli -->

Probe a deployed agent's health endpoint and its deployment's readiness with `omega deployment check`, so a CI job stops before a release is promoted to a deployment that cannot serve it.

## When to use

- **A release is about to be promoted** to a deployment ([steps](#steps)).
- **The deployment's health endpoint must answer** as you expect ([Say what a healthy answer is](#say-what-a-healthy-answer-is)).
- **The evidence should go on the release record** ([Attach the evidence to the release](#attach-the-evidence-to-the-release)).

## When not to use

- **You want to judge answers, not health** ([Run online evals](run-online-evals.md)).
- **Before deploy, on test cases** ([Gate a release in CI](gate-a-release-in-ci.md)).

## Before you start

- A built checkout, with `omega` on your `PATH`, not a shell function ([CLI](../../get-started/cli-workflows.md#an-omega-command-for-scripts-and-ci)).
- The deployed agent's health URL. It answers `GET` with a 2xx status and a small JSON body, such as `{"status":"ok"}`.
- A project directory holding `omega.agent.json`.
- No API key: the check calls no model.
- Read [Release gates](../../production/release-gates.md#release-policies-and-record-status) for how a release record uses the result.

## Steps

The steps build `check-deployment.sh`, which CI runs from the project directory after deploying.

<!-- steps -->
### Say what a healthy answer is

The check sends one `GET` to the endpoint. It passes when the status is a 2xx that `--expected-status` names, and the body contains every `--expected-body-contains` string. A body that lacks the string makes the deployment `degraded`.

<!-- verified-by: examples/docs/how-to/production/hp1/check-a-deployment/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp1/check-a-deployment/check-deployment.sh#L7-L8 -->
```bash
# Step 1: what a healthy answer looks like.
health=(--endpoint "$HEALTH_URL" --expected-status 200 --expected-body-contains '"status":"ok"')
```

### Say what the deployment must have

Readiness compares the lists you pass. Every required capability must be observed, and every credential reference resolved. `${OPENAI_API_KEY:+…}` claims the key only when the job has it. A required `rollback` capability also needs a `--rollback-ref`, the release to go back to.

<!-- verified-by: examples/docs/how-to/production/hp1/check-a-deployment/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp1/check-a-deployment/check-deployment.sh#L10-L17 -->
```bash
# Step 2: what the deployment must have before it takes traffic.
readiness=(
  --adapter kubernetes
  --required-capability health_check,rollback
  --observed-capability health_check,rollback
  --credential-ref OPENAI_API_KEY ${OPENAI_API_KEY:+--resolved-credential-ref OPENAI_API_KEY}
  --rollback-ref "$ROLLBACK_TO"
)
```

### Run the check and keep the evidence

`--out` writes the result as JSON. The command exits 1 when the endpoint or the deployment is not ready, so `set -e` stops the job here.

<!-- verified-by: examples/docs/how-to/production/hp1/check-a-deployment/check.test.ts -->
<!-- include: examples/docs/how-to/production/hp1/check-a-deployment/check-deployment.sh#L19-L22 -->
```bash
# Step 3: run the check and keep its evidence for the release record.
mkdir -p .omega/gate
omega deployment check --id support-api --kind kubernetes --environment production \
  "${health[@]}" "${readiness[@]}" --out .omega/gate/deployment.json
```

### Attach the evidence to the release

A release record reads the file. Its `deployment` gate passes on a `ready` target. Under the `release` policy anything else fails it, and `release create` exits 1 for the blocked record; under `development`, a `degraded` target is only a warning.

<!-- verified-by: examples/docs/how-to/production/hp1/check-a-deployment/check.test.ts -->
```bash
omega release create --spec omega.agent.json --policy release --contract-policy release \
  --deployment-target .omega/gate/deployment.json
```

[Gate a release in CI](gate-a-release-in-ci.md) adds the other evidence the `release` policy requires.
<!-- /steps -->

<details><summary>Source</summary>

The probe and its pass rule: `packages/core/src/deployments.ts:403-412`. The readiness findings: `packages/core/src/deployments.ts:496`, `packages/core/src/deployments.ts:531`, `packages/core/src/deployments.ts:539`. When the CLI runs readiness, writes `--out` and picks its exit code: `packages/cli/src/deployment-command.ts:60-98`. The release record's `deployment` gate: `packages/core/src/releases.ts:6374-6398`.

</details>

## Check that it works

Run the script against your deployment:

<!-- verified-by: examples/docs/how-to/production/hp1/check-a-deployment/check.test.ts -->
```text title="Your deployment: the test runs this script against a local endpoint"
HEALTH_URL=https://agents.example.com/support/health ROLLBACK_TO=<previous release id> bash check-deployment.sh
```

CI runs it three times against a stand-in endpoint: healthy with the key set, healthy without it, and answering 503. The check script prints each result and the evidence file's verdicts:

<!-- verified-by: examples/docs/how-to/production/hp1/check-a-deployment/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp1/check-a-deployment/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp1/check-a-deployment/check.ts -->
```text
deployed and healthy: Deployment ready: Deployment adapter kubernetes is ready for support-api. (exit 0)
  evidence: target ready, health ready, adapter ready
OPENAI_API_KEY not set: Deployment not ready: Deployment adapter kubernetes has 1 readiness finding for support-api. (exit 1)
  evidence: target failed, health ready, adapter failed
  critical missing_credential: Deployment adapter kubernetes is missing credential ref OPENAI_API_KEY.
endpoint answers 503: Deployment not ready: Deployment adapter kubernetes has 1 readiness finding for support-api. (exit 1)
  evidence: target degraded, health degraded, adapter degraded
  warning health_not_ready: Deployment target support-api health is degraded.
```

A critical finding fails the deployment. A warning, here the unhealthy endpoint, makes it `degraded`. Either way the command exits 1, with the findings in the evidence file.

## Variations

<!-- tabs -->
<!-- tab: A target file -->
Describe the target once, in a file your deploy step writes:

<!-- include: examples/docs/how-to/production/hp1/check-a-deployment/deployment.target.json -->
```json
{
  "id": "support-api",
  "kind": "kubernetes",
  "environment": "production",
  "healthUrl": "https://agents.example.com/support/health",
  "adapter": "kubernetes"
}
```

<!-- verified-by: examples/docs/how-to/production/hp1/check-a-deployment/check.test.ts -->
```bash
omega deployment check --target deployment.target.json --expected-status 200 --out .omega/gate/deployment.json
```

With `--target`, the file's fields are used, and `--id`, `--kind`, `--status`, `--adapter` and `--environment` are ignored. An `adapter` in the file turns readiness on.
<!-- tab: Health only -->
Without an adapter or a readiness flag, the check probes the endpoint and nothing else:

<!-- verified-by: examples/docs/how-to/production/hp1/check-a-deployment/check.test.ts -->
```bash
omega deployment check --endpoint "$HEALTH_URL" --id support-api
```

It prints `Deployment ready: Deployment target support-api is ready (200).` and exits 0 on any 2xx. An endpoint that does not answer prints `Deployment not ready: Deployment target support-api health check failed.` and exits 1.
<!-- /tabs -->

The other flags, all on [`omega deployment`](../../reference/cli.md#omega-deployment):

| Flag | What it does |
| --- | --- |
| `--health-url <url>` | Probes this URL instead of `--endpoint`, which is still recorded |
| `--timeout-ms <ms>` | How long the probe waits; 5,000 ms when omitted |
| `--expected-status 200,204` | A comma-separated list of accepted codes |
| `--status <planned\|ready\|degraded\|failed>` | The status you declare before the probe; the probe's result replaces it |
| `--secret-ref`, `--resolved-secret-ref` | Secret references, compared like credential references |
| `--require-adapter-readiness` | Runs readiness even with no adapter declared, and fails with `missing_adapter` |
| `--json` | Prints the evidence instead of the one-line verdict |

<details><summary>Source</summary>

A target file is read in place of the flags: `packages/cli/src/deployment-command.ts:100-104`, `packages/cli/src/deployment-command.ts:124-158`. The status and body checks, and the default timeout: `packages/core/src/deployments.ts:403-412`. Readiness runs when an adapter or a readiness flag is present: `packages/cli/src/deployment-command.ts:64-68`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The probe is one request, with no retry. A deployment still starting fails it: wait for your rollout before you run the check.
> - Only a 2xx passes, even when `--expected-status` names another code.
> - Readiness compares the lists you pass. It does not read environment variables, secrets or your cluster itself.
> - The check records evidence and changes nothing: it does not deploy, route traffic or roll back.

## If something goes wrong

- `omega release create --deployment-endpoint <url>` does not probe the URL, so its target is only `planned` and the `deployment` gate does not pass: pass this check's `--out` file with `--deployment-target` instead.
- [Deployment](../../help/troubleshooting/deploy.md): a health check that fails, or a server that does not start.

## Related

<!-- cards -->
- [Production checklist](../../production/checklist.md): every check before an agent serves real users.
- [Release gates](../../production/release-gates.md): the gates a release record evaluates.
- [Gate a release in CI](gate-a-release-in-ci.md): this check as one step of the whole gate.
- [Cookbook 54 · CI release gate](../../../../examples/cookbook/54-ci-release-gate/README.md): the gate as a recipe, with a local health server.
<!-- /cards -->
