# Run the local web GUI
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/web-gui/serve.test.ts applies-to=cli,web -->

Chat with Omega's built-in agent from a browser on your own machine with `omega web`, on the offline echo model or on a model endpoint you choose. This is a local console, not a hosted service.

## When to use

- **Try an agent in a browser with no key.** Start it on the echo model ([Start it with no key](#start-it-with-no-key)).
- **Chat with a model you host.** Point it at your endpoint ([Point it at your model](#point-it-at-your-model)).
- **A script on your machine sends turns over HTTP.** ([Send a turn from a script](#send-a-turn-from-a-script)).

<details><summary>Source</summary>

`examples/docs/deploy/web-gui/serve.live.test.ts` runs step 2 on a local Ollama: `OMEGA_DOCS_LIVE_OLLAMA=qwen2.5:0.5b node --import tsx --test examples/docs/deploy/web-gui/serve.live.test.ts`. CI does not run it. In a recorded run, `POST /api/chat` asked for the capital of France, and the model's reply was `Paris.`

</details>

## When not to use

- **Anyone else can reach the port.** The console's only login is the one-time address it prints ([Security](#security)); serve your own endpoint ([Embed an agent in a Node server](embed-in-a-node-server.md)).
- **You work in a terminal.** Use `omega chat` ([Quickstart](../get-started/quickstart.md)).

## Before you start

- Node.js 22.18+ and Omega ([Installation](../get-started/installation.md)). In an unknown folder, start `omega`, not `npx`: npm can run files from it before Omega starts.
- A directory the agent may change: its file and shell tools act there.
- For real answers, an OpenAI-compatible endpoint (vLLM, Ollama, LM Studio or a LiteLLM proxy), or a vendor credential saved with `omega login`.

## Steps

<!-- steps -->
### Start it with no key

<!-- verified-by: examples/docs/deploy/web-gui/serve.test.ts -->
```bash
mkdir -p scratch
omega web --workspace scratch
```

```text title="Example output (your port will differ)"
Omega Chat web GUI running at http://127.0.0.1:51992/?token=3q2-7Rk…  (Ctrl-C to stop)
  It opens once. Press Enter here for a new address.
```

Open the printed address, token included: it works once ([Security](#security)). With no `--backend`, the offline `echo` model answers each message with `Echo:` and the message.

A reload, a second tab or a restarted browser shows the same conversation, as long as the server runs.

### Point it at your model

<!-- verified-by: examples/docs/deploy/web-gui/serve.test.ts -->
```bash
export OMEGA_MODEL_BASE_URL=http://127.0.0.1:8000/v1 OMEGA_MODEL=my-model
omega web --backend gateway --port 8919 --workspace scratch
```

`--backend gateway` sends each turn to the Chat Completions endpoint at `OMEGA_MODEL_BASE_URL`, as the model `OMEGA_MODEL`, with `OMEGA_MODEL_API_KEY` as a bearer token when you set it. Without `OMEGA_MODEL_BASE_URL` the command exits 1 before it opens a port. For a vendor, save its key once with `omega login`, then pass `--backend openai` or another vendor name.

### Send a turn from a script

A script signs in first: the printed address redirects to one that holds the session.

<!-- verified-by: examples/docs/deploy/web-gui/serve.test.ts -->
```bash
session=$(curl -s -o /dev/null -D - 'http://127.0.0.1:8919/?token=<token>' | tr -d '\r' | sed -n 's/^[Ll]ocation: \/#s=//p')
curl -s -H "x-omega-web-session: $session" http://127.0.0.1:8919/api/chat -H 'content-type: application/json' \
  -d '{"message": "Can I return a gift?", "sessionId": "demo"}'
```

The answer is JSON with the `reply` and the `runId`. Turns with the same `sessionId` share one history, so the model sees the earlier questions and answers.

### Stop it

Press Ctrl-C or send `SIGTERM`: running turns get 5 seconds, then callers get an error without unfinished text, and the server exits 0. A second signal ends tool commands, closes connections and exits. Sessions, traces, and memory without `--mind-dir` end with the process.
<!-- /steps -->

<details><summary>Source</summary>

The backends: `packages/cli/src/web-command.ts:172-207`. The bind address, workspace and port defaults: `packages/cli/src/web-command.ts:413`, `packages/cli/src/web-command.ts:424`, `packages/cli/src/web-command.ts:663`. The chat route and its per-session history: `packages/cli/src/web-command.ts:680-752`. The signal handlers: `packages/cli/src/web-command.ts:1996-2012`.

</details>

## Check that it works

The check script runs `omega web --backend gateway` against a scripted local endpoint: two turns in one session, then a request from another website.

<!-- verified-by: examples/docs/deploy/web-gui/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/web-gui/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/web-gui/check.ts -->
```text
GET / -> 200 text/html; charset=utf-8
POST /api/chat -> 200 Noted: "Can I return a gift?".
POST /api/chat -> 200 You have asked 2 questions. The first was "Can I return a gift?".
POST /api/chat from https://other.example -> 403 {"error":"forbidden","reason":"cross-origin request from \"https://other.example\" refused (only this server's own page may call it)"}
model calls: 2, model name sent: my-model
SIGTERM -> exit code 0
```

The request from another website is refused before any model call.

## Security

Each start prints an address with a one-time token: the first visit redirects (`303`) to `/#s=<session>` with no `Set-Cookie` header, and the page takes the session out of the address. The token works once for 10 minutes; reuse gets `403`, a wrong token `401`, a browser the page, which says so. Every `/api/` request sends `x-omega-web-session` (`credentials: "omit"`), or gets `401`. No error repeats a token.

Two checks come first; a request that fails one gets `403` with a reason:

- **Other websites.** A request with an `Origin` header must come from the server's own page, and a browser sends one on every cross-site request. `curl` sends none, and still needs the session.
- **DNS rebinding.** On a loopback bind, the `Host` header must name `127.0.0.1`, `localhost`, `[::1]` or the bind address.

The session stops other programs and users on the same machine; whoever can read that terminal can open the address once. A non-loopback `--host` needs `--allow-remote`. With `--tls-cert` and `--tls-key` it serves HTTPS; without them it serves plain HTTP, so put a TLS-terminating proxy in front of it or forward the port over SSH.

<details><summary>Source</summary>

`packages/cli/src/web-command.ts:366-405` and `packages/cli/src/web-command.ts:524-539`. The refusal without `--allow-remote` and the warning with it: `packages/cli/src/web-command.ts:1929-1937`, `packages/cli/src/web-command.ts:1938-1943`. `--spec`: `packages/cli/src/web-command.ts:142-158`, `packages/cli/src/web-command.ts:1899-1913`. `--backend vertex`: `packages/cli/src/web-agent-spec.ts:37-46`.

</details>

## Options

| Flag or variable | Default | What it does |
| --- | --- | --- |
| `--backend echo` | the default | The offline echo model. No key. |
| `--backend gateway` | | An OpenAI-compatible endpoint: `OMEGA_MODEL_BASE_URL` (required), `OMEGA_MODEL`, `OMEGA_MODEL_API_KEY` |
| `--backend vertex` | | Gemini on Vertex AI from the first non-blank credential path in `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA`, `GOOGLE_APPLICATION_CREDENTIALS`, as `omega chat --backend vertex` |
| `--backend <vendor>` | | An Omega Connect vendor such as `anthropic` or `openai`, with the credential from `omega login` or the vendor's key variable. A vendor Omega routes natively but Connect does not know (`cohere`, `bedrock`, `azure`) also needs `--model <id>` |
| `--model <id>` | the vendor's default | The model on `--backend`; refused without `--backend` |
| `--max-output-tokens <n>` | Omega's per-call default | Holds every model call's output allowance at or below `n` tokens. A free tier that limits output per minute (Groq allows 1000) needs it |
| `--spec <file>` | the built-in agent | An agent spec to serve instead of `omega-web-chat` |
| `OMEGA_CHAT_LIVE` | unset | Selects `gateway` when no `--backend` is given |
| `--port <n>` | `0` | The port, 0 to 65535. `0` lets the system pick a free one |
| `--host <h>` | `127.0.0.1` | The bind address. A non-loopback address needs `--allow-remote` |
| `--allow-remote` | off | Allow a non-loopback `--host` |
| `--tls-cert <file>` | unset | PEM certificate for direct HTTPS; must be paired with `--tls-key` |
| `--tls-key <file>` | unset | PEM private key for direct HTTPS; must be paired with `--tls-cert` |
| `--workspace <dir>` | the current directory | The sandbox root for the agent's file and shell tools |
| `--mind-dir <dir>` | `OMEGA_CODE_WORKER_MIND_DIR`, else none | A memory store on disk, instead of memory in the process |
| `--token-file <file>` | | Write the one-time token to this file (mode 0600). Without a terminal the printed address leaves the token out, so a service needs it. The file stays on disk when the server stops. `SIGUSR2` makes the server write a new token to it |

**The model: `--backend` and `OMEGA_CHAT_LIVE`.** With no `--backend`, the GUI serves `echo`, unless `OMEGA_CHAT_LIVE` holds any non-empty value, which selects `gateway`.

`gateway` refuses to start without `OMEGA_MODEL_BASE_URL`, printing `The gateway backend needs an OpenAI-compatible endpoint`.

A vendor backend with no stored or environment credential also exits 1 before it binds; it does not fall back to `echo`.

`vertex` resolves Gemini on Vertex AI as `omega chat` does, and exits 1 without a key file.

Any other name exits 2 with `Unsupported omega web backend`, the closest backends when one is close and the known ones, unless only Omega's own routes reach it, as for `bedrock`: that exits 1 unless you also pass `--model`.

Refusals print on standard error, not standard output; a flag `omega web` does not take, such as `--prot`, exits 2 and is named only by its position.

The `--backend=<name>` spelling is refused too: write `--backend <name>`.

`OMEGA_MODEL` names the model sent to the endpoint, and `OMEGA_MODEL_API_KEY` goes out as a bearer token when set.

**Where it listens: `--port` and `--host`.** `--port` takes a whole number from 0 to 65535. Anything else exits 1 before the server binds. With `0`, read the port from the `running at` line. Keep `--host` on a loopback address. Any other address, `0.0.0.0` included, exits 1 before the server binds unless `--allow-remote` is given; with it, the server starts, and without TLS it prints a warning on stderr: whoever can read the traffic can take over the login.

**Which agent: `--spec`.** `--spec <file>` serves your agent spec on the GUI's model and toolkit, as above. A missing or invalid spec exits 1 before the server binds.

**Signing in: Enter, `--token-file` and the browser's storage.** Enter in the server's terminal prints a new address. Without a terminal, start the server with `--token-file <file>` and send it `SIGUSR2` (`kill -USR2 <pid>`, not on Windows): it writes a new token there. A new address replaces the last one, and opening it ends the login before it, so one person at a time uses the page. A login holds for 8 hours. The page keeps its session in the browser's storage for this address and port, which no other site or port can read; whoever uses that browser profile, or can read its files, has the session too. After a new address the same browser goes on where it was, whoever sits at it. Another browser starts empty: nothing of the one before is in its Traces and Memory views or in what the model is sent, and a copied conversation link opens an empty one. What Omega learned for the folder is there for both. Whoever puts `omega web` behind a proxy of their own gives everybody with the start link the whole chat, with the rights of the person who started it. An answer is only ever drawn as text, and the page's Content-Security-Policy runs no script but its own.

**What it acts on and remembers: `--workspace` and `--mind-dir`.** The sandbox is rooted at `--workspace`, so point it at a directory you are willing to let the model change. With `--mind-dir`, or `OMEGA_CODE_WORKER_MIND_DIR`, a store on disk replaces the in-process memory store and feeds the Memory and Capabilities views. What another browser said after a new address is saved there too, but after a restart the Memory view leaves it out. Sessions and traces stay in the process either way.

<details><summary>Source</summary>

`packages/cli/src/web-command.ts:172-207`, `packages/cli/src/web-agent-spec.ts:37-46` and `packages/cli/src/web-command.ts:1821-2010`. A `--backend` name no command knows exits 2: `packages/cli/src/backend-provider.ts:54-58`.

</details>

### What the agent may do

By default `omega web` serves one built-in agent, `omega-web-chat`, with session memory and automatic learning that promotes a correction at once (`promoteAfter: 1`). `--spec <file>` serves your agent spec instead, on the model `--backend` picked; its `tools` list can only narrow the web toolkit, and its `sandbox` and `handoffs` are dropped. The toolkit offers the model file, shell, search and web tools, and browser tools when this machine has a Playwright Chromium or a supported system Chrome, Chromium or Edge; without one, `GET /api/tools` lists the browser as unavailable in its notes. The server decides each call. Where it needs a yes, the page shows the whole call with **Allow** and **Deny**, and the turn waits. A call that the page cannot show whole (over 4,000 characters, or with hidden characters) is refused, and the page names it. A request to `/api/chat` or `/api/chat/stream` is never asked about: what needs a yes is refused there at once.

- File writes and edits run, inside the sandbox rooted at `--workspace`. The name `.ssh` in any folder, and `.git`, `.env`, `.omega` and `secrets` at the root, are off-limits, a `.git` further down can be read and not written, and so are the credential stores under your home (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gcloud`, `~/.kube`, `~/.docker/config.json`, `~/.netrc`, `~/.git-credentials`, `~/.config/gh`, `~/.npmrc`, `~/.pypirc`, `~/.cargo/credentials`, `~/.cargo/credentials.toml`, `~/.azure`, `~/.terraform.d`, `~/.config/op` and `~/Library/Keychains`); the commands `rm`, `sudo`, `shutdown`, `reboot`, `mkfs` and `dd` are denied.
- Shell commands are risk-classified: low risk runs, and any higher risk needs a yes.
- In a directory with reduced trust, one you marked reduced in `omega chat` or one with no trust decision, only tools that read inside the workspace run without a yes. A tool that reaches the network needs one too: `fetch_url`, `web_search`, `web_fetch`, the browser tools and any other tool that declares `openWorld` or a network permission. A model could otherwise send a file it read to another host, in a URL or a search query.
- In such a directory the server prints one line at start saying so. Each refusal names the way out: run `omega permissions trust-directory trusted` in that directory, at a terminal, or make the request from `omega chat`, which asks you first.
- The toolkit holds only Omega's own tools. Any other tool, whatever its name, runs here only when it is defined in code or imported from OpenAPI and declares itself read-only. An MCP, forged, team-written or composite tool, or one with no provenance, needs a yes even when it declares itself read-only.
- Commands run without inheriting your environment. With `--confine-shell auto`, the default, the operating system confines the shell where it can: on macOS (Seatbelt), a command writes only inside `--workspace` and the temp directories and cannot read off-limits secret paths; on Linux 5.13+ (Landlock), writes stay confined to `--workspace` and the temp directories while arbitrary reads stay open unless a mount namespace is active. Where kernel confinement is unavailable, and with `--confine-shell off`, the shell is not kernel-confined, so point `--workspace` at a directory you are willing to let the model change. `--confine-shell required` refuses to run a command where confinement is unavailable. Without the flag, `OMEGA_SHELL_CONFINEMENT` sets the mode.

A turn that reads as a task and changes something, such as a file write, also gets a check by an independent verifier call on the same model. On a paid endpoint, such a turn costs more than one call.

<details><summary>Source</summary>

The agent: `packages/cli/src/web-command.ts:139-151`; browser tools only with a usable Chromium-family browser: `packages/cli/src/agent-platform-tools.ts:213-218`; `--spec`: `packages/cli/src/web-agent-spec.ts:16-35`. The sandbox and its restrictions: `packages/cli/src/web-command.ts:67-109`. The approval decisions: `packages/cli/src/web-approval-gate.ts:218-344`. In a reduced directory, a read runs only when it does not reach the network (`packages/cli/src/chat/unattended-trust-gate.ts:55-88`), and every network call goes to the gate whatever the tool's own approval policy (`packages/cli/src/chat/unattended-trust-gate.ts:97-104`, set at `packages/cli/src/web-command.ts:460`). The line at start: `packages/cli/src/web-approval-gate.ts:360-369`, printed at `packages/cli/src/web-command.ts:427`. The verifier call on a writing task: `examples/cookbook/72-local-web-gui/index.test.mjs:116-157`.

</details>

## The HTTP API

| Route | What it does |
| --- | --- |
| `GET /` | The chat page |
| `POST /api/chat` | One turn: `{ message, sessionId?, image? }` in, `{ reply, verificationCaveat?, runId, usage?, recalled? }` out. `verificationCaveat` is set when the verifier could not confirm the answer. With no `sessionId` the turn joins the session `web`. An empty message or bad JSON gets `400`; a failed turn gets `500 { error }`, cut to 300 characters; a turn cancelled by a stop gets `503 { error }` |
| `POST /api/chat/stream` | The same turn as server-sent events: `{ delta }` frames, then `{ done: true, reply, verificationCaveat?, runId, usage?, recalled? }`, or `{ error }`. A caveat also arrives as a last `{ delta }` before `done` |
| `GET /api/conversation?id=<id>`, `POST /api/conversation`, `POST /api/conversation/stop` | The page's own conversations: follow one, write to it (`{ id, message, image? }`) and stop its answer. For the page only, so they can change. A caller that hangs up on `/api/chat` still stops that turn |
| `GET /api/traces` | `200 { traces }`: the last 100 turns, newest first. Each entry has `runId`, `sessionId`, `input`, `reply` (cut to 240 characters), `tools` (`[{ name, ok }]`), `at` (milliseconds since the epoch), and, when present, `totalTokens` and `contextRot` |
| `GET /api/web-asks`, `POST /api/web-yes` | The calls that wait for a yes of this login, and the answer to one (`{ id, approved }`). For the page only, so they can change |
| `GET /api/tools`, `GET /api/posture` | The tools offered to the model, and the sandbox and approval rules |
| `GET /api/memory` | `200 { memory, total }`: what the agent remembers, newest first. Each item has `id`, `scope`, `content` (cut to 280 characters), `tags`, `createdAt` and `provenance` (`null`, or `{ source, writerAgentId?, gateStatus? }`). A store failure gets `500 { error }` |
| `/api/learning`, `/api/overview`, `/api/organs`, `/api/capabilities`, `/api/ship`, `/api/surface-parity`; `POST /api/eval` | The page's other views; `/api/eval` runs eval cases |

`image` is a `data:` or `http(s)` URL, sent to the model with the message. The page sends one picture for each message, at most 2,000 pixels long and without the place where a photo was taken. A body of `/api/chat` can have 200,000 characters.

### Eval

<!-- verified-by: examples/docs/deploy/web-gui/serve.test.ts -->
```bash
curl -s -H "x-omega-web-session: $session" http://127.0.0.1:8919/api/eval -H 'content-type: application/json' \
  -d '{"cases": [{"input": "hello world", "expectContains": "HELLO"}, {"input": "xyz", "expectContains": "absent"}]}'
```

```text title="Response on the echo model (formatted for reading)"
{"eval":{"results":[
  {"input":"hello world","expectContains":"HELLO","output":"Echo: hello world","passed":true},
  {"input":"xyz","expectContains":"absent","output":"Echo: xyz","passed":false}],
 "passed":1,"total":2}}
```

| Part | Behavior |
| --- | --- |
| `cases` | Each `{ input, expectContains? }` runs as one turn of the served agent, in order. The first 20 run; an entry without a string `input` is skipped. The cases join no chat session and are not in `GET /api/traces` |
| Pass | The reply contains `expectContains`, ignoring case; with none given, the case passes when it runs |
| Result | `{ input, expectContains, output, passed, error? }`; `output` is cut to 200 characters. A turn that fails has `passed: false`, an empty `output` and an `error` |
| No `cases`, or none with an `input` | `200` with `{"eval":{"results":[],"passed":0,"total":0}}` |
| A body that is not JSON | `400 {"error":"invalid JSON body"}` |
| No session | `401` |
| `GET /api/eval` | `404 {"error":"not found"}`; the server has no `405` |

<details><summary>Source</summary>

`packages/cli/src/web-command.ts:113-137`, `packages/cli/src/web-command.ts:523-656`, the run-log entry `packages/cli/src/web-command.ts:215-230`, the traces route `packages/cli/src/web-command.ts:581-585`, the memory handler `packages/cli/src/web-command.ts:863-891`, `packages/cli/src/web-command.ts:253`, and the stream handler at `packages/cli/src/web-command.ts:760-856`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Its only login is the one-time address it prints, over plain HTTP. [Details](../help/known-issues.md#some-open-source-servers-listen-over-plain-http)
> - One process on one machine: two `omega web` processes share no state.
> - With `OMEGA_SEMANTIC_RECALL=1`, memory recall embeds text with the [first provider whose key is set](../memory/embeddings.md#semantic-recall-in-the-cli), and bills that account.

<details><summary>Source</summary>

The embedder the CLI installs before it runs any command other than `omega agents`: `packages/cli/src/cli-main.ts:897-928`, `packages/cli/src/cli-main.ts:1466-1467`.

</details>

## If something goes wrong

- [Models and keys](../help/troubleshooting/models-and-keys.md): the endpoint or the vendor refuses the turn.
- [Deploy](../help/troubleshooting/deploy.md): the server does not start, or the page gets `403`.

## Related

<!-- cards -->
- [See your run](../get-started/see-your-run.md): the web GUI as the last step of the first tutorial.
- [Embed an agent in a Node server](embed-in-a-node-server.md): serve your own agent over HTTP instead.
- [Cookbook 72](../../../examples/cookbook/72-local-web-gui/README.md): the GUI driven from a test, including a writing task.
- [CLI reference: `omega web`](../reference/cli.md#omega-web): the full help text.
<!-- /cards -->
