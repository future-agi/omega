# Deploy a TypeScript agent to a control plane
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/omega-deploy/session.ts applies-to=cli -->

Use the Omega CLI to deploy a TypeScript Studio project to a control plane that speaks `omega-deploy/1`, then check its status and read its logs.

## Before you start

- Have `omega` on your `PATH`.
- Use a Studio project directory containing `omega.studio.json`.
- Have a control plane that speaks `omega-deploy/1`, such as one you run yourself, at an HTTPS URL. `omega deploy --control-plane` refuses `futureagi.com` URLs. The examples use `https://deploy.example.com`.
- Save the workspace token in `~/deploy-token`, in a file readable only by you. In CI, set `OMEGA_CONTROL_PLANE_TOKEN` instead; see [From a CI job](deployments-api.md#from-a-ci-job).

The TypeScript example below is `support-bot`, an agent on the `echo` model that needs no model key.

Use this `omega.studio.json` in the project directory:

<!-- include: examples/docs/deploy/omega-deploy/support-bot/omega.studio.json -->
```json
{
  "name": "support-bot",
  "entries": [
    { "id": "support", "kind": "agent", "module": "./agent.ts", "export": "support" }
  ]
}
```

Use this `agent.ts` beside it:

<!-- include: examples/docs/deploy/omega-deploy/support-bot/agent.ts -->
```ts
import { agent, createOmega, InMemoryTraceSink } from "@omega/core";
import type { studioRuntimeHooks } from "@omega/studio";

export const support = agent({
  id: "support",
  name: "Support",
  instructions: "Answer questions about orders in one or two sentences.",
  model: "echo"
});
// Studio needs the app export to run an agent entry. As a function it gets Studio's hooks: a tool that needs a yes then asks you.
export const app = (studio: ReturnType<typeof studioRuntimeHooks>) =>
  createOmega({ ...studio, agents: [support], trace: new InMemoryTraceSink() });
```

Run every command from the project directory, using your control plane's URL in place of `https://deploy.example.com`.

## Steps

### Deploy

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy --control-plane https://deploy.example.com --token-file ~/deploy-token
```

The CLI checks the project, bundles it, uploads the bundle and prints each status change. The deployment is named after the project; use `--name` to choose another name.

The CLI saves the deployment's access token under the project's `.omega/deploy/control-plane/` and prints only the file path. Send the file's contents as `Authorization: Bearer` to the deployment's URL.

The CLI waits up to 600 seconds for the deployment to become live. Use `--timeout <seconds>` to change the wait, and check status if the wait ends while it is building. See the [`omega deploy` reference](../reference/cli/deploy.md) for all flags.

### Set environment variables and secrets

Use `--env NAME=value` for plain settings and `--secret NAME` for secrets. With `--control-plane`, a secret named with `--secret` is sent by name only; the control plane reads its value from its own secret store. A dotenv file that `langgraph.json` names in `env` is sent as secret values in the create request (keys are printed first, as `sending keys: … as secrets to <host>`), over https or loopback only; a flag wins over the file key by key, and `--no-project-env` leaves `langgraph.json` `env` out. Changing settings or secret names creates a new revision.

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy --control-plane https://deploy.example.com --token-file ~/deploy-token \
  --env SUPPORT_TONE=friendly
```

In the Console, each revision lists its variable names and secret-reference names under **Environment names for revision N**. The panel says: “Only names are shown. To change them, redeploy from the project with the CLI.”

When you read a deployment through the Console control plane's Deployments API, each revision shows variable values as `[redacted]` and secret references by name. Your deployed agent receives the actual values. See [Deployments API](deployments-api.md) for the calls.

Changing environment variables from the Console is **In progress**.

## Check that it works

`omega deploy status` exits 0 only when the deployment is live and its health check passes.

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy status --control-plane https://deploy.example.com \
  --token-file ~/deploy-token --name support-bot
```

### Read logs

Read the running agent's output:

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy logs --control-plane https://deploy.example.com \
  --token-file ~/deploy-token --name support-bot
```

Add `--build` for the build and activation log, or `--follow` to keep reading new lines.

### List deployments

List the workspace's deployments:

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy list --control-plane https://deploy.example.com --token-file ~/deploy-token
```

### List revisions

Read the deployment's revision history:

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy revisions --control-plane https://deploy.example.com \
  --token-file ~/deploy-token --name support-bot
```

## Change, roll back or remove

### Deploy a change

Deploy again after changing the project. Changes to files, settings or secret names make a new revision. See [Deploy a change](quickstart.md#deploy-a-change) for the full steps.

### Roll back

Use `omega deploy rollback <revision>` with `--yes` to serve a previously served revision again. An accepted rollback does not confirm that the switch is complete; check `omega deploy status`. See [Roll back](quickstart.md#roll-back) for the full steps.

### Rotate the access token

Request a new access token with `omega deploy rotate-token` and `--yes`. The new token replaces the saved one, and clients may need it. See [Rotate the access token](quickstart.md#rotate-the-access-token) for the full steps.

### Remove the deployment

Use `omega deploy teardown` with `--yes` to remove the deployment. Teardown deletes the deployment and its stored runs and cannot be undone. An accepted teardown is not a completed deletion. See [Tear it down](quickstart.md#tear-it-down) for the full steps.

## Call your deployed agent

Use `connect` from `@omega/sdk` to call your deployed agent; follow [Call a deployed agent from code](connect-to-a-deployment.md).

## Manage deployments from code

The Omega SDK's `DeploymentClient` can create, list and roll back deployments on a control plane, and reports failures as `DeploymentClientError`. npm publication is pending, so this guide gives no install command. See the [DeploymentClient reference](../reference/sdk/deployments.md) for its methods.

## Limits

- Console logs filter time, detected level and literal text; see [log-filter limits](deployment-operations.md#filter-console-logs).
- A step-by-step Console walkthrough is In progress.
## If something goes wrong

- If the deploy command stops waiting while the deployment is still building, run `omega deploy status`; use `--timeout <seconds>` to wait longer.
- If `omega deploy status` exits with a non-zero code, read the build and activation log: add `--build` to the `omega deploy logs` command.
- `omega deploy --control-plane` refuses `futureagi.com` URLs; use your own control plane's URL.

## Related

- [Deploy to a control plane in five minutes](quickstart.md)
- [`omega deploy` reference](../reference/cli/deploy.md)
- [Deployments API](deployments-api.md)
- [Call a deployed agent from code](connect-to-a-deployment.md)
