# Run the image omega deploy build makes on your own runtime
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/run-the-image -->

Build with `omega deploy build --tag` when you want to run your project on your own Docker host, VM or orchestrator, without a deployment control plane.

## Before you start

Use a [built checkout](../get-started/installation.md), Docker and a valid project. Commands below run from the checkout root; `omega` means `node packages/cli/dist/index.js`. The example project uses the keyless `echo` model. For your project, supply provider credentials at runtime, not as build arguments.

## Steps

### 1. Build and prepare a token

`omega serve token` uses the token-file creation and digest functions of `omega serve`. It saves a new bearer token owner-only (0600), reuses an existing file, and prints only its `sha256:<64 hex>` digest. Keep the bearer file outside the image; clients need the original token, not its digest. Do not enable shell tracing. If you exported the digest (`export TOKEN_DIGEST=...`, `set -a`, or a CI env block), unset it before running this step again: the CLI hides the values of credential-named environment variables in what it prints, so `omega serve token` exits 1, naming the variable, instead of printing a digest that such a variable already holds.

<!-- verified-by: examples/docs/deploy/run-the-image/run.docker.test.ts -->
```bash
omega deploy build --project examples/docs/deploy/omega-deploy/support-bot --tag support-bot:1.0
TOKEN_DIGEST=$(omega serve token --file .omega/run-image/token)
docker volume create support-data
```

### 2. Run it with Docker

The named volume persists the store; its initial contents inherit the image's writable `/data` ownership. Keep the loopback binding and put your TLS proxy in front of it.

<!-- verified-by: examples/docs/deploy/run-the-image/run.docker.test.ts -->
```bash
docker run -d --name support-bot --stop-timeout 30 \
  -p 127.0.0.1:8080:8080 -v support-data:/data \
  -e "OMEGA_SERVE_TOKEN=$TOKEN_DIGEST" support-bot:1.0
```

## Check that it works

The server takes a few seconds to start, so poll health until it answers HTTP **200**. The entries request returns **200** with the bearer token and **401** without it. The Docker test checks these statuses and removes its own container and volume; it is opt-in, not a recorded execution. Kubernetes/ECS examples below have static contract checks only.

<!-- verified-by: examples/docs/deploy/run-the-image/run.docker.test.ts -->
```bash
until curl -fsS http://127.0.0.1:8080/health; do sleep 1; done
{ printf 'Authorization: Bearer '; cat .omega/run-image/token; } |
  curl --fail --header @- http://127.0.0.1:8080/studio/v1/entries
curl -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/studio/v1/entries
docker stop --time 30 support-bot
```

Stopping preserves `support-data`. Start the container again when you want to serve traffic.

## Runtime contract

| Setting | Value |
| --- | --- |
| Listener | HTTP on `0.0.0.0:8080` inside the container. |
| User | Unprivileged `node`; provision mounts writable by UID/GID 1000 with the default Node base. |
| Store | SQLite at `/data/studio.sqlite`; writable persistent `/data`, one replica. |
| Token | Required `OMEGA_SERVE_TOKEN`, preferably a `sha256:` digest; `--token-file` is the alternative when overriding the command. |
| Health | Unauthenticated `GET /health`; with the serve token or the platform's own token it also reports `activity.inFlight`. The image also has a Docker HEALTHCHECK. |
| Answer size | `omega serve` cuts each agent step's answer at 256 KiB (262,144 UTF-8 bytes) by default, unless the step's agent spec sets its own `outputTruncation`, and marks a cut answer `outputTruncation.reason: "byte_limit"`; `GET /studio/v1/info` reports the limit as `limits.outputTruncationBytes`. Raise it with `OMEGA_OUTPUT_TRUNCATION_BYTES`, or disable it with `0` or `off`. The cap is not redaction: it does not limit stored data, checkpoints, traces or provider logs. |
| Stop | `omega serve` allows 20 seconds for runs to drain, then stops its worker and listener; give the orchestrator at least 30 seconds, the stop timeout Omega's own deployments use. |
| Reserved environment | Keep the baked values for `OMEGA_DEPLOY_NAME` and `OMEGA_DEPLOY_REVISION`. Do not repurpose the run-events variables below. Set `OMEGA_SERVE_PUBLIC_ORIGIN` to the HTTPS origin callers use, so A2A cards list absolute URLs. |

`OMEGA_SERVE_TOKEN`, `OMEGA_DEPLOY_NAME`, `OMEGA_DEPLOY_REVISION`, `OMEGA_DEPLOY_PUBLIC_ORIGIN`, `OMEGA_RUN_EVENTS_URL`, `OMEGA_RUN_EVENTS_KEY_ID`, `OMEGA_RUN_EVENTS_SECRET_FILE`, `OMEGA_RUN_EVENTS_SECRET`, `OMEGA_PLATFORM_CREDENTIAL_DIGEST`, `OMEGA_REVISION_CONTROL_DIGEST` and `OMEGA_SERVE_PLATFORM_TOKEN_DIGEST` are reserved by deployment settings validation. Here, **you** supply the serving token as the runtime operator, not through `omega deploy --env` or `--secret`. The server deletes the token variable after reading it, but only a digest keeps the bearer token out of the project's reach through Linux process environments.

<details><summary>Source</summary>

- `packages/agent-server/src/deploy/dockerfile.ts:46-54`: Port, store, drain interval and container stop timeout.
- `packages/agent-server/src/deploy/dockerfile.ts:128-152`: Writable data directory, user and entrypoint.
- `packages/agent-server/src/deploy/dockerfile.ts:175-209`: Serve command, baked identity and health check.
- `packages/agent-server/src/serve/token.ts:1-9`: Digest rationale and environment removal.
- `packages/agent-server/src/serve/token.ts:45-64`; `packages/agent-server/src/serve/token.ts:79-143`: Digest, token generation and owner-only file creation used by `omega serve token`.
- `packages/cli/src/serve-token-command.ts:111-137`: `omega serve token`: create or reuse the file, refuse a digest-only file or a line the CLI would print masked, warn on a loose reused file, print only the digest.
- `packages/agent-server/src/deploy/protocol.ts:119-132`: Reserved names.
- `packages/studio/src/store/sqlite.ts:332`: WAL mode.

</details>

### A second token for the platform's own calls

A platform that runs a customer's agent holds only the digest of the customer's token, so it cannot call the agent itself: from a cron, for example, or from a Test button. Give the server a second token for those calls. `omega serve token --file <another file>` makes one and prints its digest; pass that printed digest (`sha256sum` of the file also counts the line end and gives a digest no token matches) as `OMEGA_SERVE_PLATFORM_TOKEN_DIGEST` beside `OMEGA_SERVE_TOKEN`, keep the token file on the platform's side, and send the token as `Authorization: Bearer <token>` (on the LangGraph routes `x-api-key` works too). Without the variable nothing changes: the server accepts the serve token only.

| Question | Answer |
| --- | --- |
| Who is the caller? | `{ kind: "service" }`; the serve token's caller stays `{ kind: "token" }`. [Authorization handlers](custom-auth.md) can tell them apart, and Studio's receipts record `service` instead of `token`. |
| What does it reach? | The routes the serve token reaches, and no others. It cannot create or steer a swarm over HTTP (`/swarm/v1`); that stays with the serve token. The two tokens share one set of `Idempotency-Key` values, so give the platform's keys a prefix of their own. |
| And with a project's own sign-in (`authenticate`)? | Neither token admits anyone by itself: the project's rules decide. See [the platform's service identity](project-auth.md#the-platforms-service-identity). |
| Where does it go? | The server compares digests in constant time and does not log the token. Once it has recognised the token in `Authorization: Bearer` or `x-api-key`, it removes that header before a route, a hook or Studio reads the request. Send it in no other form or header, because the project's code may read those. The project's worker and its tools do not inherit the variable. JavaScript the server loads itself, such as a sign-in module or a custom route, can read the digest in the server's environment; a digest admits nobody. |
| What if the value is wrong? | The server does not start when the value is empty, is not `sha256:<64 hex digits>`, or equals another credential digest the server holds. To stop accepting the token, remove the variable and start the server again. To change it, set the new digest and start the server again; the customer's token is not affected. |

An image that `omega deploy` builds on its own runtime image says by itself that its server reads the variable, so you do not have to compare versions. The label `org.omega.runtime.capabilities` is a comma-separated list of fixed words, and `platform-token-digest` is the word for this variable. Read it before you start a container: `docker image inspect --format '{{index .Config.Labels "org.omega.runtime.capabilities"}}' support-bot:1.0`. When the word is missing, do not count on the variable: update Omega and build the image again with `--rebuild-runtime`. An image built on [your own `bridge.image`](your-own-container.md) never carries the label. There, ask the running server: it lists the same word in `capabilities` of `GET /studio/v1/info`, which needs a token or the project's own sign-in. Neither place tells whether the variable is set, and `GET /health` does not name it.

### Health and activity

`GET /health` answers 200 when the server takes work and 503 while it starts, drains or cannot run any entry. A request that carries the serve token (`Authorization: Bearer <token>`) also gets `activity.inFlight`: the runs this server is starting, executing or saving plus the runs waiting in its queue, as one whole number, with no run id or name. An idle server answers that request with `{"status":"ok","worker":"ready","deployment":{"name":"support-bot","revision":1},"activity":{"inFlight":0},"tool_journal":{"required":true,"entries":[{"id":"support","source":"default"}]},"stopped":null}`. Without the token, or with a wrong one, the body has no `activity`.

A host that scales a deployment to zero can probe `/health` with the serve token and stop the replica when `activity.inFlight` is 0. When an authenticated body has no `activity`, the server could not read its count: keep the replica up. Anonymous probes, such as a load balancer's, see whether the server takes work and not how busy it is.

<details><summary>Source</summary>

- `packages/agent-server/src/serve/health.ts:76-111`: How the health body is built, and when the activity count is left out.
- `packages/agent-server/src/serve/agent-server.ts:522-525`: The server reads the count from memory, for an authenticated probe only.

</details>

For Kubernetes, ECS and VM examples, see [Adapt the server image to Kubernetes, ECS and VMs](run-the-image-runtimes.md).

## If something goes wrong

A missing/invalid token prevents startup; permission errors need a writable `/data`. A 401 needs the original bearer token. Check registry access and volume attachment before replacing a stopped instance.

## Related

- [`omega deploy`](../reference/cli/deploy.md): build, push and Dockerfile flags.
- [Call a deployed agent from code](connect-to-a-deployment.md): runtime clients.
- [Deploy your own container](your-own-container.md): compose a bridge image instead.
