# Deploy to a control plane in five minutes
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/omega-deploy/session.ts applies-to=cli -->

Take a Studio project to a running deployment on a control plane that speaks `omega-deploy/1`, then read it, change it, roll it back, give it a new access token and remove it. Each step is one `omega deploy` command.

## Before you start

- `omega` on your `PATH` ([Installation](../get-started/installation.md)).
- A Studio project: a directory with an `omega.studio.json`. This page deploys a copy of `examples/docs/deploy/omega-deploy/support-bot/`, one agent on the `echo` model, so it needs no model key:

<!-- include: examples/docs/deploy/omega-deploy/support-bot/omega.studio.json -->
```json
{
  "name": "support-bot",
  "entries": [
    { "id": "support", "kind": "agent", "module": "./agent.ts", "export": "support" }
  ]
}
```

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

- A control plane that speaks `omega-deploy/1`, at an `https` URL. This page uses `https://deploy.example.com`. Omega's self-hosted Deployments is one: [host Omega yourself](self-hosting.md), and the control plane serves Deployments when Docker answers at boot (`OMEGA_WORKSPACE_DEPLOYMENTS`, see [Deployment operations](deployment-operations.md)). Without a control plane, run the project on your own Docker with `omega deploy --local-docker`. For the hosted Future AGI platform, `omega deploy --platform` creates, lists and shows deployments only; see [Use Omega with the Future AGI platform](managed-offering.md).
- Its workspace token, saved in `~/deploy-token` and readable only by you (`chmod 600 ~/deploy-token`). In a CI job, set `OMEGA_CONTROL_PLANE_TOKEN` instead: see [From a CI job](deployments-api.md#from-a-ci-job).

Run every command from the project directory.

## Steps

<!-- steps -->
### Deploy

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy --control-plane https://deploy.example.com --token-file ~/deploy-token
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts deploy timeout=120 -->
```text
  Declared native entry "support" "agent" "./agent.ts"
Deploying support-bot to https://deploy.example.com (3 files, sha256 13ac5a31192a)
  revision 1: building
  revision 1: live
Deployed support-bot revision 1: live
  URL             https://support-bot--4b1f0c8e2a9d7f36.deploy.example.com (reported as reachable from the network)
  Token file      /home/me/support-bot/.omega/deploy/control-plane/origin-v1-0e51b1418f31e6d2bb3dc38561043ed25c3b0092b282c5daf5e0b5164b486772/support-bot/dep-4b1f0c8e2a9d7f36/token (send its contents as Authorization: Bearer)
```

The CLI checks the project, bundles it, uploads the bundle and prints each status change, stopping when the deployment goes live. The deployment is named after the project; `--name` picks another name.

The control plane returns an access token for the served project once. The CLI saves it under the project's `.omega/deploy/control-plane/` and prints only the path. Send the file's contents as `Authorization: Bearer` to the deployment's URL.

### Check its status

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy status --control-plane https://deploy.example.com \
  --token-file ~/deploy-token --name support-bot
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts status timeout=120 -->
```text
support-bot: revision 1 live, health ok
  Live revision  1
  URL             https://support-bot--4b1f0c8e2a9d7f36.deploy.example.com (reported as reachable from the network)
```

### Read its logs

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy logs --control-plane https://deploy.example.com \
  --token-file ~/deploy-token --name support-bot
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts logs timeout=120 -->
```text
Omega agent server: support-bot, 1 entry (support)
  URL     http://127.0.0.1:8080  (listening on all interfaces; health: /health, API: /studio/v1)
  Token   Authorization: Bearer <the token whose digest is in OMEGA_SERVE_TOKEN>
  Store   /data/studio.sqlite
Ready: omega serve answers on http://127.0.0.1:8080
  Studio  http://127.0.0.1:8080/
  Token   OMEGA_SERVE_TOKEN  (the variable's name; the token itself is not printed)
  Agents  support
  Try     curl -fsS http://127.0.0.1:8080/health
```

That is what the serving container printed. `--build` prints the build and activation log instead, and `--follow` prints new lines for as long as you leave it running. When the Studio page asks for the server token, paste the serve token itself, not the `sha256:` digest that `OMEGA_SERVE_TOKEN` holds: a digest does not open the page.

### List the workspace's deployments

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy list --control-plane https://deploy.example.com --token-file ~/deploy-token
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts list timeout=120 -->
```text
1 deployment:
  support-bot  revision 1 live, live revision 1  https://support-bot--4b1f0c8e2a9d7f36.deploy.example.com (reported as reachable from the network)
```

### Deploy a change

Deploy again with a setting. A change to the files, the settings, the secret names or whether it serves Studio makes a new revision. The same deploy repeated sends the same Idempotency-Key, so it makes none.

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy --control-plane https://deploy.example.com --token-file ~/deploy-token \
  --env SUPPORT_TONE=friendly
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts redeploy timeout=120 -->
```text
  Declared native entry "support" "agent" "./agent.ts"
Deploying support-bot to https://deploy.example.com (3 files, sha256 13ac5a31192a)
  revision 2: building
  revision 2: live
Deployed support-bot revision 2: live
  URL             https://support-bot--4b1f0c8e2a9d7f36.deploy.example.com (reported as reachable from the network)
  Token file      /home/me/support-bot/.omega/deploy/control-plane/origin-v1-0e51b1418f31e6d2bb3dc38561043ed25c3b0092b282c5daf5e0b5164b486772/support-bot/dep-4b1f0c8e2a9d7f36/token (existing; not changed; send its contents as Authorization: Bearer)
  No new access token was returned. Any existing token file for this deployment is unchanged. Check your control plane's token-rotation instructions before requesting a new token.
```

The control plane returned no new access token, so the saved file keeps its old contents. List the revisions:

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy revisions --control-plane https://deploy.example.com \
  --token-file ~/deploy-token --name support-bot
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts revisions timeout=120 -->
```text
support-bot: 2 revisions, newest first; revision 2 is live (*).
  * r2  live        2026-11-02T09:03:00.000Z  sha256 13ac5a31192a
    r1  superseded  2026-11-02T09:01:00.000Z  sha256 13ac5a31192a
```

### Roll back

Serve revision 1 again. `--yes` confirms the change.

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy rollback 1 --control-plane https://deploy.example.com \
  --token-file ~/deploy-token --name support-bot --yes
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts rollback timeout=120 -->
```text
Rollback of support-bot to revision 1 accepted (revision 2 was live); the control plane is switching. Check it with: omega deploy status --control-plane 'https://deploy.example.com' --token-file '/home/me/deploy-token' --name 'support-bot'
```

The command sends the revision that was live as a fence and does not wait for the switch. Run the status command again; once the switch is done:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts status-after-rollback timeout=120 -->
```text
support-bot: revision 1 live, health ok
  Live revision  1
  URL             https://support-bot--4b1f0c8e2a9d7f36.deploy.example.com (reported as reachable from the network)
```

### Rotate the access token

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy rotate-token --control-plane https://deploy.example.com \
  --token-file ~/deploy-token --name support-bot --yes
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts rotate-token timeout=120 -->
```text
Issued a new access token for support-bot.
  Token file      /home/me/support-bot/.omega/deploy/control-plane/origin-v1-0e51b1418f31e6d2bb3dc38561043ed25c3b0092b282c5daf5e0b5164b486772/support-bot/dep-4b1f0c8e2a9d7f36/token (send its contents as Authorization: Bearer)
  Crons           none on this deployment
  If the old token may have been seen by someone else, delete every cron made before this rotation and create again the ones you want.
```

The new token replaces the saved one, and clients of the deployment may need it for subsequent requests.

### Tear it down

<!-- verified-by: examples/docs/deploy/omega-deploy/session.test.ts -->
```bash
omega deploy teardown --control-plane https://deploy.example.com \
  --token-file ~/deploy-token --name support-bot --yes
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts teardown timeout=120 -->
```text
Teardown accepted for support-bot; deletion is in progress. 'No deployment named support-bot.' means the control plane no longer lists that name in this workspace.
omega deploy status --control-plane 'https://deploy.example.com' --token-file '/home/me/deploy-token' --name 'support-bot'
```

Teardown deletes the deployment and its stored runs, and cannot be undone. Accepting the teardown does not mean deletion is complete.
<!-- /steps -->

## Check that it works

`omega deploy status` exits 0 only when the deployment is live and its health check passes, so a script can rely on its exit code. After the teardown, the workspace does not list the deployment:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts list-after-teardown timeout=120 -->
```text
No deployments in this workspace.
```

CI runs every command on this page with the built CLI against a stand-in control plane on `127.0.0.1`, and checks what each one prints and sends.

## If something goes wrong

**The token is refused.** The control plane answered 401 or 403, and the command exits 1:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts token-refused timeout=120 -->
```text
The control plane refused to list deployments (HTTP 401, unauthorized): the token was not accepted. Check --token-file or OMEGA_CONTROL_PLANE_TOKEN and workspace permissions.
```

Check that `~/deploy-token` holds the workspace token, not the deployment's access token, and that the workspace lets it manage deployments.

**The rollback is refused.** Another revision went live after the command read the deployment:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/omega-deploy/session.ts rollback-refused timeout=120 -->
```text
The control plane refused to roll back (HTTP 409, revision_conflict): revision 3 is live now; read the deployment again and decide again.
```

Run `omega deploy revisions` again and decide again. You cannot roll back to a revision that has not served.

**No deployment has that name.** Status, logs, revisions, rollback and rotate-token find the deployment by `--name` in the workspace, and exit 1 with `No deployment named <name>.` when there is none. `omega deploy list` shows the names.

**The deploy is still building when it stops waiting.** The CLI waits 600 s and exits 1 with the `omega deploy status` command to check it later; `--timeout <seconds>` waits longer. A failed revision exits 1 with the control plane's message.

## Related

- [`omega deploy`](../reference/cli/deploy.md): every form and flag, local Docker included.
- [Deployments API](deployments-api.md): the calls behind these commands, for a CI job.
- [Call a deployed agent from code](connect-to-a-deployment.md): run the deployment from your own code, or as another agent's tool.
- [Host Omega yourself](self-hosting.md): what runs from this repository, and where its state lives.
- [Check a deployment](../how-to/production/check-a-deployment.md): probe a deployment's health before a release is promoted.
