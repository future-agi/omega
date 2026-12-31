# Set up and log in
<!-- page: type=core-component status=ready evidence=ci applies-to=cli,chat -->

Connect `omega chat` to a model: a cloud vendor, a model on your machine, your own OpenAI-compatible endpoint, or Vertex AI. Read this after [The terminal agent](index.md).

<!-- glance -->
- **Commands:** `omega login`, `omega auth status`, `omega setup`, and `omega chat --backend <name>`; inside a session, `/login`, `/model` and `/getstarted`
- **Where credentials go:** `~/.omega/connect.json` for Connect vendor API keys and OAuth tokens; `~/.omega/auth.json` for Future AGI AI Gateway sessions and `--provider <id>` multi-provider keyring profiles ([Log in](#log-in)); an API key in the vendor's environment variable or a `~/.omega/<vendor>.key` file works too
- **Evidence:** tested in CI: every transcript on this page is the built CLI in a temporary home directory, with placeholder keys and no network call
- **Run it:** `pnpm docs:snippets --only chat/ch1`
- **Errors:** `omega login` refuses an unknown vendor and lists the known ones. See [How it behaves under failure](#how-it-behaves-under-failure)
<!-- /glance -->

## When to use

- **First run of `omega chat`:** pick a backend and log in ([Smallest working example](#smallest-working-example)).
- **A model on your machine,** with no key ([Use a model on your machine or your own endpoint](#use-a-model-on-your-machine-or-your-own-endpoint)).
- **Your organisation uses Vertex AI** ([Use Vertex AI](#use-vertex-ai)).
- **A project should default to one model** ([Save a default for a project](#save-a-default-for-a-project)).

<details><summary>Source</summary>

The live test checks two things with real services: `--backend gateway` answers from `qwen2.5:3b` on a local Ollama server, and with only `GOOGLE_APPLICATION_CREDENTIALS` set the chat picks Vertex AI and prints the notice below. `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/chat/ch1/chat.live.test.ts`. CI does not run it. With the chat's full tool list, the 3B model answered but did not reliably call `file_read` (once it asked for `../README.md`, which the sandbox refused); pick a larger local model for agent work.

</details>

## When not to use

- **Models in your own code,** not the chat ([Switch providers](../how-to/models/switch-providers.md), [Use a local model](../how-to/models/use-a-local-model.md)).
- **Offline docs or tests:** `--backend echo` needs no setup ([The terminal agent](index.md)).

## Smallest working example

Store an Anthropic key, list stored vendors, run an offline turn, and check the next chat's model.

<!-- verified-by: examples/docs/chat/ch1/login.test.ts -->
```bash
printf %s "$ANTHROPIC_API_KEY" | omega login anthropic --api-key --key-stdin
omega auth status
echo "hello" | omega chat --backend echo --json
echo "/model" | omega chat --no-tui
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/login.ts timeout=90 -->
```text
$ printf %s "$ANTHROPIC_API_KEY" | omega login anthropic --api-key --key-stdin
Stored anthropic API key (secret(anthropic-apiKey:…<last 4>)) in ~/.omega/connect.json.
Note: could not verify anthropic API key (offline: OMEGA_OFFLINE=1); key saved unverified. Run `omega doctor --online` once online.

$ omega auth status
omega auth · store: ~/.omega/connect.json
ToS acknowledged for subscription/OAuth paths: no

  anthropic: apiKey (manual) secret(anthropic-apiKey:…<last 4>)
  openai: not configured
  openai-chatgpt: not configured
  google: not configured
  groq: not configured
  openrouter: not configured
  poe: not configured
  xai: not configured
  deepseek: not configured
  mistral: not configured
  qwen: not configured
  moonshot: not configured
  zai: not configured
  nvidia: not configured
  together: not configured
  fireworks: not configured
  cerebras: not configured
  perplexity: not configured
  ollama: not configured
  lmstudio: not configured
  huggingface: not configured
  baseten: not configured
  nebius: not configured
  upstage: not configured
  ai21: not configured
  siliconflow: not configured
  sarvam: not configured
  deepinfra: not configured
  sambanova: not configured
  aimlapi: not configured
  clova: not configured
  featherless: not configured
  telnyx: not configured
  apertis: not configured
  doubleword: not configured
  github-copilot: not configured
  snowflake-cortex: not configured
  opencode: not configured
  azure: not configured
  gitlab: not configured
  digitalocean: not configured
  vertex: not configured (run `omega auth login --vertex --adc`)
  claude-code: not found on PATH (install Claude Code to use a Claude subscription through it)

$ echo "hello" | omega chat --backend echo --json    # explicit offline turn
Echo: hello

$ echo "/model" | omega chat --no-tui    # the saved default /model block
  model:
    status    : current
    current   : claude-opus-5-6
    provider  : anthropic
    backend   : anthropic
    context  : 200000 tokens (family)
    auto      : off
    switch    : /model <name>
    auth      : /login --json shows credential setup without printing secrets
    safety    : no model turn | no network call | no credential mutation | no secret output
    next      : /model <name> | /models --json | /health --json
```

`omega login` stores keys in mode-0600 `~/.omega/connect.json` (printing only their last characters) and makes that vendor your default chat backend in `~/.omega/config.json`. At a terminal the first line has `(ending in …<last 4>)`; the block above is what a script gets. `omega auth status` lists supported vendors. `/model` resolves the saved default backend without a model turn or network call.

Typed into a terminal, `omega login anthropic --api-key` asks for the key with a masked prompt, so it stays out of your shell history.

For a headless ChatGPT/Codex sign-in, `omega login openai --oauth --device` prints the OpenAI device URL and user code, polls until you approve in a real browser, then completes the PKCE authorization-code exchange and stores the OAuth credential. Fixture tests cover the device URL and exchange.

<details><summary>Source</summary>

`omega login` resolves the vendor and stores an API key at `packages/cli/src/auth-command.ts:623-660` and `:603-640`; the store writes mode 0600 in a 0700 directory at `packages/cli/src/connect/store.ts:132-135`. The offline notice that names a stored vendor is `packages/cli/src/chat/backend-resolution.ts:70-77`, used at `:351-373`.

</details>

## Configuration

In local interactive `omega chat` (TTY, no `--json`, default `flagship` organs), answer text appears after the built-in check decision, not token by token. Watch the live activity line for progress while you wait; tool or approval views may take its place in the full-screen interface.

The skeptic asks a model to review completion claims about executed work; it does not guarantee correctness. The skeptic adds one model call for each answer it actually checks. Repairs and continuations can add checks; skipped answers add no skeptic call. See [Checking work before it finishes](approvals-and-safety.md#checking-work-before-it-finishes) for eligibility and exceptions.

For live reply text without waiting for the skeptic, use `--lean` (or `--organs lean`). It builds no organs, so there are no skeptic calls or skeptic-triggered repairs. Streaming still needs a streaming provider and no other output check. Separate full-screen completion checks can still run and can add model calls. If both flags are supplied, `--organs` takes precedence over `--lean`.

Every backend `--backend` accepts. Aliases work anywhere the name does, in `--backend` and in `omega login`:

| Backend | Aliases | Credential | Speaks |
| --- | --- | --- | --- |
| `echo` | `local`, `offline` | none | offline; replies with your text |
| `anthropic` | `claude` | `ANTHROPIC_API_KEY`, or a key stored by `omega login claude` | Anthropic Messages |
| `openai` | `codex`, `gpt` | `OPENAI_API_KEY`, or a Codex login imported with `omega auth login --openai --reuse` | OpenAI Responses |
| `azure` | `azure-openai`, `azure-ai` | `AZURE_OPENAI_API_KEY`, or `az account get-access-token` (Entra ID) | native Azure OpenAI Chat Completions; set `AZURE_OPENAI_ENDPOINT` or `AZURE_OPENAI_RESOURCE` |
| `google` | `gemini` | `GEMINI_API_KEY` | OpenAI-compatible Chat Completions |
| `groq` | | `GROQ_API_KEY` | Chat Completions |
| `openrouter` | | `OPENROUTER_API_KEY` | Chat Completions; any model id it routes |
| `xai` | `grok` | `XAI_API_KEY` | Chat Completions |
| `deepseek` | | `DEEPSEEK_API_KEY` | Chat Completions |
| `mistral` | | `MISTRAL_API_KEY` | Chat Completions |
| `qwen` | `dashscope`, `alibaba`, `tongyi` | `DASHSCOPE_API_KEY`, or Qwen Code subscription OAuth (`omega login qwen --oauth`) | Chat Completions |
| `moonshot` | `kimi` | `MOONSHOT_API_KEY` | Chat Completions |
| `zai` | `glm`, `zhipu` | `ZAI_API_KEY` | Chat Completions |
| `nvidia` | `nim`, `nemotron` | `NVIDIA_API_KEY` | Chat Completions |
| `together` | `togetherai` | `TOGETHER_API_KEY` | Chat Completions |
| `fireworks` | `fireworksai` | `FIREWORKS_API_KEY` | Chat Completions |
| `cerebras` | | `CEREBRAS_API_KEY` | Chat Completions |
| `perplexity` | `pplx`, `sonar` | `PERPLEXITY_API_KEY` | Chat Completions |
| `github-copilot` | `copilot`, `github` | `GITHUB_TOKEN`, or Device OAuth (`omega login github-copilot --oauth`) | Chat Completions (`api.githubcopilot.com` or GHE) |
| `digitalocean` | `do-genai`, `do-ai` | `DIGITALOCEAN_ACCESS_TOKEN` or DigitalOcean OAuth (`omega login digitalocean --oauth`) | Chat Completions (`inference.do-ai.run`) |
| `ollama` | | none; the server at `OLLAMA_HOST`, or `http://localhost:11434/v1` | Chat Completions |
| `lmstudio` | `lm-studio`, `lms` | none; the server at `http://localhost:1234/v1` | Chat Completions |
| `gateway` | `omega`, `futureagi` | `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL`, `OMEGA_MODEL_API_KEY` | Chat Completions to any endpoint |
| `vertex` | `vertex-ai`, `gcp-vertex` | `omega auth login --vertex --adc` imports read-only gcloud ADC; service-account key files remain supported | native Gemini on Vertex AI |
| a custom id | | the variable its providers file names | Chat Completions or Anthropic Messages |

The settings that choose a backend and its model:

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `--backend <name>` | backend id | see [Pick a backend](#pick-a-backend) | The backend for this launch |
| `--model <name>` | model id | the backend's default | The model on that backend, or a [shorthand](#model-shorthands) that names one. A model the catalog does not list for that vendor is refused, except on `openrouter` |
| `OMEGA_<VENDOR>_MODEL` | model id | the backend's default | The default model for one vendor, for example `OMEGA_ANTHROPIC_MODEL` or `OMEGA_OPENROUTER_MODEL` |
| `<VENDOR>_API_KEY` | secret | none | The vendor's key, read from the chat's environment (the Credential column above) |
| `~/.omega/<vendor>.key` | file | none | A key in a file, for example `~/.omega/mistral.key` |
| `.omega/chat.config.json` | file | none | The project's saved `backend` and `model`. `omega setup` and a typed `/model` switch write it |
| `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL`, `OMEGA_MODEL_API_KEY` | URL, model id, secret | none, `omega-default`, none | The endpoint, model and key for `--backend gateway` |
| `OMEGA_PROVIDERS_FILE` | path | `~/.omega/providers.json` | The file of custom providers; entries may declare an `oauth` block with explicit endpoints or an `issuer` for RFC 8414 discovery |
| `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA`, `GOOGLE_APPLICATION_CREDENTIALS` | path | none | The service-account key file for `--backend vertex`; the first non-blank value in this order wins |
| `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` | string | the key's `project_id`, `global` | The project Vertex AI bills, and its location |
| `OMEGA_AGENT_LOOP_MODEL` | model id | `gemini-3.5-flash` | The Vertex AI model |

`--backend` and `--model` are per launch. `OMEGA_<VENDOR>_MODEL` changes one vendor's default everywhere, and `.omega/chat.config.json` changes the default for one project. A saved model only applies while you stay on the saved backend: `--backend` with another vendor uses that vendor's default model, or the model `~/.omega/config.json` saves with it. Signing in saves no model, so you get Omega's current default until you pick one. Earlier versions saved their default: once the provider ends it, the next chat uses and saves the current one; while it still works it stays, and an interactive chat offers a new default once if it costs no more.

A key can come from four places, and the chat checks them in a fixed order (next section). Use the environment variable in CI, a key file for one machine, and `omega login` to store it once for every project. When a variable or key file replaces the saved default account, the chat says so at the start and in `/status`. It names the variable or file, never the key.

`omega setup --provider <vendor>`, or `omega connect --provider <vendor>`, sets up that one vendor. A vendor whose key is already stored or set is reported ready. Otherwise, in a terminal, setup asks for its key straight away; `ollama` and `lmstudio` need none. In a terminal, `omega setup openai` does the same.

With no terminal, a ready vendor exits 0, and so do `ollama` and `lmstudio`, with nothing stored. Any other vendor exits 2, naming `omega login <vendor> --api-key --key-stdin`, which stores it, and so does every vendor that needs a key with `--add` or `--force`. With either flag, `ollama` and `lmstudio` exit 2 and say how to start their server. Checked first, `--json` or a headless flag such as `--answers` exits 2 and names the answers' `backend` instead. A `--provider` with no name after it exits 2 too.

`OMEGA_MODEL_BASE_URL` and its two companions point `--backend gateway` at any server that speaks OpenAI Chat Completions. `OMEGA_PROVIDERS_FILE` names a file of such servers when you want several, each with its own id. An entry whose `kind` is neither `openai-compatible` nor `anthropic` is skipped as the file loads, with no warning, so its id is then an unknown backend. The Google Cloud variables are read only by `--backend vertex` and by the implicit Vertex AI default described below.

`omega code-worker` reaches such a server with `--base-url`, `--api-key-env` and `--model`, and no `--provider`. Its `--provider` takes only `echo`, `claude-code`, `anthropic`, `openai`, `openai-responses` and `codex`, and any other name exits 2:

<!-- verified-by: packages/cli/src/provider-name-entry-points.test.ts -->
```bash
TEAM_VLLM_KEY=... omega code-worker chat --base-url http://127.0.0.1:8000/v1 --api-key-env TEAM_VLLM_KEY --model qwen2.5-coder-32b --task "Summarize the README"
```

Every `omega code-worker` subcommand but `help`, and every `repl` slash command but `/help` and `/fresh <task>`, refuses the `--flag=value` form. Only `chat`, `continue`, a `repl` task and each delivery `mailbox-run` or `daemon` runs read a `--spend-*` flag, in either form, refusing any other shape. Other subcommands, except help, refuse it. With an argument, `/exit` and `/quit` end the REPL and refuse it.

A refused flag shows only its declared name or position; an unknown `--provider` exits 2 naming the closest names, or listing every name when none is close; an unclosed quote fails the slash command's turn with exit code 2.

<details><summary>Source</summary>

The vendors, their aliases, key and model variables, default models and wire formats are `VENDOR_PROFILES`, `packages/cli/src/connect/vendor-metadata.ts:31-394`. The built-in `echo`, `gateway` and `vertex` backends are `packages/cli/src/chat/provider-catalog-data.ts:30-80`. The catalog check on `--model`, with `openrouter` exempt, is `packages/cli/src/chat/backend-resolution.ts:310-366`. The saved-model rule is `packages/cli/src/chat/config.ts:1372-1413`. The Vertex AI model variables are `packages/cli/src/chat/vertex-backend.ts:37-40`. The credential variables and their precedence are `VERTEX_CREDENTIAL_ENV_KEYS` and `resolveVertexCredentialsPath`, `packages/core/src/vertex-credentials.ts:3-18`; the backend uses the resolver at `packages/cli/src/chat/vertex-backend.ts:92-104`. A providers-file entry of another `kind` is dropped without a warning at `packages/cli/src/chat/custom-providers/normalize.ts:49-52`. The code worker’s endpoint, key variable and model with no `--provider`: `packages/cli/src/code-worker-provider-setup.ts:132-135`, `packages/cli/src/code-worker-provider-setup.ts:239-240`; the names its `--provider` takes: `packages/cli/src/code-worker-provider-names.ts:16-17`. `omega setup --provider`: what it names and each refusal, `packages/cli/src/connect/setup-provider-flag.ts:38-165`, checked as setup starts at `packages/cli/src/setup-command.ts:201-205`; the vendor’s readiness `:241`, its key prompt `:364-369`, and no terminal `:337`.

</details>

### The default model

When you name no model, a backend uses the newest generally available model of its line, in about the same price range; the [provider list](../integrations/models/index.md) has each one. When that default changes, the next interactive chat says so in one line. `/model`, `--model` and `OMEGA_<VENDOR>_MODEL` name another model. When the provider answers that your account cannot use the new default, Omega goes on with the previous one, says so in one line and remembers it; a model you named is never replaced. With `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` at a server of your own, the default stays `gpt-4o` or `claude-opus-5-5`, because that server may not have the new one: name the model it serves.

OpenAI bills a request with more than 272,000 input tokens at a higher price, and OpenRouter one with 272,000 or more, so the defaults `gpt-6.2-sol` and OpenRouter's `openai/gpt-6-luna` are given only prompts at the lower price. `--max-budget-usd` counts the higher price either way.

### What works on each route

For a [subscription or OAuth sign-in](#subscriptions-and-oauth). `/login` shows the same for the route you highlight.

| Route | Chat | Tools | Images | Model list |
| --- | --- | --- | --- | --- |
| `anthropic`, `google`, `openrouter`, `xai`, `qwen`, `moonshot` | yes | yes | some models | catalog |
| `openai`, `openai-chatgpt` | yes | yes | some models | Codex catalog |
| `vertex` | yes | yes | yes | default + custom id |
| `gitlab`, `huggingface`, `opencode`, `snowflake-cortex`, `poe` | yes | yes | some models | default + custom id |
| `github-copilot`, `digitalocean` | yes | yes | no | default + custom id |
| `azure` | yes | yes | no | your deployments |
| `claude-code` (local binary) | yes | no | no | catalog |

- **Images:** with `some models`, Omega sends a picture only to a model that its downloaded models.dev catalog or its built-in list marks as reading pictures, and refuses the rest. With `no`, a picture is never sent.
- **Model list:** what the model picker shows. `catalog` lists the vendor's models, `Codex catalog` those that a ChatGPT account can use. `default + custom id` shows the built-in default, and you type any other id. For Azure, name your deployment.

### Model shorthands

On the backends below, `/model <name>` takes a shorthand, in any letter case, and switches the backend you are on to the model it stands for. The line-mode chat and the full-screen terminal both do this. At launch, `--model` takes the same shorthands, as in `omega chat --backend anthropic --model fable`, and the catalog check reads the model a shorthand names. Any name the table does not list is used as typed. `gpt` names the default model of your sign-in, so it moves when that default does. `gpt-5` is a shorthand here and names `gpt-5.5`; at launch, `--model openai/gpt-5` sends exactly `gpt-5`.

In the full-screen terminal, a single name that is a backend, or a model id the picker lists, keeps that meaning. A name that is none of these and no shorthand of your backend opens the picker with a note. For another backend's shorthand, name that backend first, as in `/model anthropic fable`. In a chat on OpenRouter or the gateway, a name such as `openai/...` or `anthropic/...` is a model there, so `/model openai/gpt-5.5` stays; `/model openai:gpt-5.5` or `/model openai gpt-5.5` moves the chat to OpenAI. The line after a switch names the provider the chat moved to. In a chat on Amazon Bedrock, `/model` also takes a Bedrock model id or ARN, such as `/model amazon.nova-pro-v1:0`.

The session names the model a shorthand stands for, with the shorthand beside it. After `--model fable` or `/model fable`, `/status` reads `model: claude-fable-5-2 (from fable)`, and in line mode `/model` reads `current   : claude-fable-5-2 (from fable)`. The full-screen status line drops the `claude-` prefix, as it does for every Claude model, and reads `fable-5-2 (from fable)`; so does the line-mode welcome line after `--model fable`. A model id typed in full has no `(from …)`. When the provider is not the one that makes the model, that line puts it first, such as `ollama/qwen2.5:3b`, on a terminal of 80 columns or more. A name too long for the line loses its middle first, such as `gateway/…/llama-3.1-70b`, so the permission mode stays in view.

In `/model --json` under `current`, and in `/status --json`, `model` is `claude-fable-5-2` and `requestedModel` is `fable`; `requestedModel` is absent when you typed the id itself or no `--model`. In line mode and budgets, the turn’s price uses `claude-fable-5-2`.

| Backend | Shorthands | Model |
| --- | --- | --- |
| `anthropic` | `opus` | `claude-opus-5-6` |
| `anthropic` | `sonnet` | `claude-sonnet-5-6` |
| `anthropic` | `haiku` | `claude-haiku-5-5` |
| `anthropic` | `fable` | `claude-fable-5-2`: Claude Fable 5.2, the newest Claude Fable. For Claude Fable 5, give its id, `claude-fable-5` |
| `openai` | `gpt` | The current default: `gpt-6.2-sol` with an API key, `gpt-6-luna` with a ChatGPT sign-in. With `OPENAI_BASE_URL` set to a server of your own, `gpt-5.5` |
| `openai` | `gpt-5`, `gpt5` | `gpt-5.5` |
| `openai` | `4o`, `gpt-4o` | `gpt-4o` |
| `google` | `gemini`, `gemini-flash` | `gemini-3.5-flash-lite` |
| `google` | `gemini-pro` | `gemini-2.5-pro` |
| `qwen` | `qwen` | `qwen4-max` |
| `qwen` | `qwen-max` | `qwen-max` |
| `qwen` | `qwen-plus` | `qwen-plus` |
| `moonshot` | `kimi` | `kimi-k3.1-pro` |
| `moonshot` | `kimi-k2` | `kimi-k3.1-pro`. Moonshot is ending its K2 models; a full id such as `kimi-k2.6` is still sent as typed while Moonshot serves it |
| `zai` | `glm` | `glm-5.3-flashx` |
| `zai` | `glm-4.6` | `glm-4.6` |
| `zai` | `glm-4.5` | `glm-4.5` |
| `zai` | `glm-air` | `glm-4.5-air` |
| `perplexity` | `sonar` | `sonar` |
| `perplexity` | `sonar-pro` | `sonar-pro` |
| `perplexity` | `sonar-reasoning` | `sonar-reasoning-pro` |

Omega's model-window table assigns Claude Fable 5.2 a 1,000,000-token window when lookup reaches that entry; usable provider-declared input/context limits and an explicit `windowMax` take precedence ([Models with a window of their own](../components/context-engineering-options.md#models-with-a-window-of-their-own)). In the default flagship mode, chat's `alpha-parity-v1` context manager uses the selected provider's live limits and model route. If no usable declared, catalog or family window is found, the fallback is 180,000 tokens. A `/model` switch is reflected on the next assembly, review or window read; a changed token window or resolved model clears derived request-view cuts without rewriting the saved conversation. This sizing does not enable transcript summarization. `omega chat --lean` does not build this context-manager organ ([Long conversations](../components/short-term-memory.md#long-conversations)).

<details><summary>Source</summary>

The shorthands are `MODEL_ALIASES` (`packages/cli/src/connect/model-aliases.ts:17-58`); `canonicalizeModelAlias` (`packages/cli/src/connect/model-aliases.ts:64-71`) is called when Connect selects the model (`packages/cli/src/connect/backend.ts:886-889`). The Connect-backed `/model <name>` path passes the name to `resolveConnectBackend` (`packages/cli/src/chat/slash-command-composition.ts:601-612`). The full-screen terminal resolves a vendor and optional id, then listed ids, then a shorthand of the active vendor (`packages/cli/src/chat/tui/model-query.ts:96-167`, `packages/cli/src/chat/tui/model-query.ts:206-220`); the active vendor is passed at `packages/cli/src/chat/tui/App.tsx:4377`. The launch check uses Connect's resolved id, but rejects a catalog miss only under the conditions in `packages/cli/src/chat/backend-resolution.ts:310-365`. Startup selects the model and records a differing shorthand (`packages/cli/src/chat/startup-runtime.ts:514-521`, `packages/cli/src/chat/session-model-label.ts:23-39`). `/model` stores and displays that name while its resolved id is current (`packages/cli/src/chat/model-surface.ts:233-237`, `packages/cli/src/chat/model-surface.ts:300-301`); labels also use it in `/status` (`packages/cli/src/chat/status-formatters.ts:2087-2096`, `packages/cli/src/chat/status-formatters.ts:2127`), the welcome line (`packages/cli/src/chat/welcome-surface.ts:72`) and the full-screen status line (`packages/cli/src/chat/tui/components/StatusBar.tsx:127`). `alphaParityProfile` leaves `windowMax` absent (`packages/agent-harness/src/agent/profiles.ts:433-442`). The function in `packages/agent-harness/src/agent/organs.ts:139-156` is `buildOrgans`; it passes `model: provider` to core and supplies `windowMax` only when configured. Chat builds those organs only in flagship mode (`packages/cli/src/chat/omega-runtime.ts:985-1004`). `createDynamicChatModelProvider` forwards live limits and route declarations (`packages/cli/src/chat/provider-ref.ts:52-58`), and `RuntimeContextManager` refreshes the resolved window and derived cuts (`packages/core/src/runtime-context-manager.ts:847-875`).

</details>

### What `auto` chooses

`--model auto`, and `/model auto` in a chat, choose among the providers you saved a key or sign-in for and those whose key variable is set:

| Case | What `auto` does |
| --- | --- |
| At a terminal, a variable you said no to | Leaves it out, and a custom provider whose settings name it as the key or in a header; also when another provider takes over from one that is down |
| `--backend <vendor>`, or a backend saved in the config | Keeps the choice on that provider, also when you said no to its variable |
| A provider added with `omega providers add` that can not start with its key, such as Azure without the name of its resource | Passes it over at the start while another one is there |
| A provider saved with `omega login` that can not start | Does not pass it over: the chat stops and says what is missing |
| Only a variable you said no to is there | Sends nothing; the chat shows how to connect a model |
| A run in CI, or one where neither input nor output is a terminal | Chooses from every set variable |

## Pick a backend

With no `--backend`, the chat decides in this order:

| Order | What decides |
|---|---|
| 1 | A `--model <provider>/<model>` that names its provider, as in `omega chat --model google/gemini-3.5-flash`: a built-in one, or one you added (`my-proxy/my-model` or `my-proxy:my-model`). An id that is another name of a built-in backend, such as `local` or `claude`, is not read as your provider here. With `--backend my-proxy`, or saved with that backend, a model name is sent as it is written. `omega run`, `omega web`, `omega mcp serve` and `omega society run` read such a `--model` the same way. With nothing saved, also an id that only one provider lists, when you added it. |
| 2 | The backend saved in `.omega/chat.config.json`, or in `~/.omega/config.json`. A `--model` id that names its maker, such as `claude-opus-5-5`, goes to that maker when you set it up; any other id stays here. When it is a project's provider that you have not confirmed, a one-shot, `--json` or piped chat exits 2 and names the command that puts it in use. |
| 3 | Vertex AI, when the first non-blank value of `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` and `GOOGLE_APPLICATION_CREDENTIALS` names a readable key ([Use Vertex AI](#use-vertex-ai)). |
| 4 | `gateway`, when `OMEGA_CHAT_LIVE` holds any value; it needs `OMEGA_MODEL_BASE_URL`. |
| 5 | The offline `echo` backend; one-shot and `--json` launches exit 1. Replies and that refusal name the credential or added provider, or say none is connected; an explicit `--backend echo` or `--model echo` runs quietly. |

| Saved backend | What it does with a `--model` id |
|---|---|
| OpenRouter and other aggregators, `gateway`, Azure, Vertex AI, Ollama, LM Studio, a provider of your own | Keeps every id you type, because it may serve it itself. Only the name of another provider of your own, as in `--model <name>/<model>`, leaves it. |
| OpenAI or Anthropic behind your own address in `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` | Keeps every id, except `<provider>/<model>` with the name of a provider you added. |
| `claude-code` | Keeps every id, and refuses one that is not Claude's. |
| OpenAI, Anthropic, Google or another provider whose own key is missing while the gateway's `AGENTCC_API_KEY` pays for it | Keeps every id. When a chat leaves a key or sign-in of your own for a provider that only this key pays for, one line says so. |
| A ChatGPT sign-in | Goes to another maker you name only when a key for that maker is there, and one line says which key pays and how to stay. Without one it stays, and the line says how to add it. It keeps every OpenAI model, also when you type `codex` or `gpt`, so it never turns into a billed OpenAI key; `--model openai` alone, `--model openai:<id>` or `--backend openai` uses the key. |
| Any other | An OpenAI id, `codex` or `gpt` goes to a stored ChatGPT sign-in before an OpenAI key, and `--model openai/<id>` to the key. |
| All of these | An id with a size or `latest` after the colon, such as `<name>:7b`, is a local model's tag and names no provider. To go elsewhere, name the provider with `--backend`. |

Environment API keys cannot select a backend: `OPENAI_API_KEY` alone leaves chat on `echo`; pass `--backend openai` for OpenAI.

Named vendors resolve credentials in order: stored OAuth/subscription token, vendor environment variable, `~/.omega/<vendor>.key`, `omega login` API key, then keyless `ollama`/`lmstudio`. These `/model` launches resolve without model turns or calls to a vendor:

<!-- verified-by: examples/docs/chat/ch1/backends.test.ts -->
```bash
echo "/model" | omega chat --backend groq --json
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/backends.ts timeout=120 -->
```text
$ omega chat --backend echo
  backend=echo  model=echo
$ omega chat --backend ollama --model qwen3
  backend=ollama  model=qwen3
$ omega chat --backend lmstudio
  backend=lmstudio  model=local-model
$ GROQ_API_KEY=... omega chat --backend groq
  backend=groq  model=openai/gpt-oss-120b
$ OPENROUTER_API_KEY=... OMEGA_OPENROUTER_MODEL=qwen/qwen3-coder omega chat --backend openrouter
  backend=openrouter  model=qwen/qwen3-coder
$ omega chat --backend mistral    # key in ~/.omega/mistral.key
  backend=mistral  model=mistral-large-latest
$ TEAM_VLLM_KEY=... OMEGA_PROVIDERS_FILE=~/.omega/custom-providers.json omega chat --backend team-vllm
  backend=team-vllm  model=qwen2.5-coder-32b
$ omega setup --answers '{"backend":"ollama","model":"qwen3"}' --apply --check --yes && omega chat
  backend=ollama  model=qwen3
$ omega chat --backend openai
  setup required: No openai credential found.
$ omega chat --backend gateway
  setup required: The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, OMEGA_MODEL_API_KEY), or choose another backend with --backend.
$ omega chat --backend vertex
  setup required: No Vertex service-account credential found.
```

With a local server running and no model named, `ollama` and `lmstudio` use a model it has. `OMEGA_OPENROUTER_MODEL` changed one vendor's default model. `omega setup --answers` saved a backend, so a plain `omega chat` used it. The last three found no credential and opened setup mode, naming what to set.

<details><summary>Source</summary>

The backend order is `resolveChatBackendRoute`, `packages/cli/src/chat/backend-resolution.ts:195-538`: the canonical `--model` path `:194-200`, a vendor `:202-269`, the implicit Vertex AI route `:255-285`, `gateway` `:305-333` (and `OMEGA_CHAT_LIVE` with no backend, `:454-459`), `vertex` `:334-350`, `echo` `:351-373` (where a `--model` with no backend to run on is refused), a custom provider `:375-383`. The credential order is `packages/cli/src/connect/backend.ts:827-833`. A saved backend is injected as `--backend` by `packages/cli/src/chat/config.ts:1372-1397`; the user-level file is `packages/cli/src/chat/config.ts:714-717`.

</details>

## Log in

`omega login` writes Connect vendor credentials to `~/.omega/connect.json` (mode `0600`, one entry per vendor, managed by `omega auth status` and `omega auth logout`) and writes Future AGI AI Gateway sessions and `--provider <id>` keyring profiles to `~/.omega/auth.json` (mode `0600`, managed by `omega auth list|providers|switch|remove|refresh`). An API key or token given with `--provider` for `openai`, `anthropic`, `google`, `github-copilot` or `openrouter` goes to both files, and `omega auth logout <vendor>` removes both copies. `OMEGA_PROFILE` selects a separate `connect.json`; `auth.json` is one file for all profiles:

| Command | What it stores |
| --- | --- |
| `omega login <vendor> --api-key` | An API key in `~/.omega/connect.json` for any vendor in the table above, typed at a masked prompt. In a script, pipe it in with `--key-stdin` |
| `omega login` | Nothing at first. Opens an interactive picker: Claude subscription via local Claude Code, Anthropic Console API key, OpenAI API key, OAuth / subscription sign-in (every vendor in [Subscriptions and OAuth](#subscriptions-and-oauth), including Anthropic Claude Pro/Max native OAuth, by its number: the name `anthropic` there starts local Claude Code), or any vendor API key |
| `omega login claude` | An Anthropic API key in `~/.omega/connect.json`: it opens the Anthropic Console's API-keys page in your browser, then asks for the key you create there at a masked prompt. Usage is metered |
| `omega login --reuse` / `omega login claude-code` | No Claude token stored: checks `claude auth status --json` on your unmodified local Claude Code CLI (`claude`), launches `claude auth login --claudeai` interactively if needed, and sets `claude-code` (`omega chat --backend claude-code` and `omega code-worker chat --provider claude-code`) |
| `/login` → `Reuse existing login` | Reads an existing Codex login (`~/.codex/auth.json`) or Claude Code login (`~/.claude/.credentials.json`, or the macOS `Claude Code-credentials` Keychain item) without changing it, copies the API key or subscription token into `~/.omega/connect.json`, and makes `openai` or `anthropic` available to `/model` |
| `omega login --pair` | A pairing request and its receipts in `~/.omega/pairing/pairings.json`, and no model credential: for a box with no browser, approved from another Omega install that shares its Omega home (`$OMEGA_HOME`, such as a mounted home directory). Approval from a browser on another machine needs a pairing endpoint the public CLI does not ship; the box prints an approval link only when `OMEGA_PAIR_URL_BASE` names one |
| `omega login <vendor> --oauth` | OAuth token (or user-owned API key for OpenRouter and Poe) in `~/.omega/connect.json` for a supported OAuth vendor (`anthropic`, `openai`, `openai-chatgpt`, `google`, `vertex`, `github-copilot`, `openrouter`, `xai`, `gitlab`, `qwen`, `moonshot`, `huggingface`, `opencode`, `snowflake-cortex`, `digitalocean`, `poe`) or a config-declared one; `vertex` imports gcloud ADC with `--adc`, stored mode `0600`. Config-declared providers use `oauth` endpoints from `~/.omega/providers.json`, or RFC 8414 discovery when only `issuer` is supplied. Google supports **Gemini / AI Ultra subscription (Sign in with Google)** through Google's official installed-app OAuth registration, with PKCE loopback or headless code paste; set `OMEGA_OAUTH_GOOGLE_CLIENT_ID` and `OMEGA_OAUTH_GOOGLE_CLIENT_SECRET` to the registration Gemini CLI ships (without a client ID, sign-in exits `2`), and existing `~/.gemini/oauth_creds.json` credentials can be imported read-only with `--reuse`. For GitHub Copilot, an existing editor login from `~/.config/github-copilot/apps.json` is imported read-only before device OAuth. Shows only that vendor's terms notice; unsupported vendors exit `2`. |
| `omega auth login --azure --reuse --resource <name>` | Imports an Entra bearer token from the official Azure CLI (`az account get-access-token`) read-only into `~/.omega/connect.json`; set `AZURE_OPENAI_ENDPOINT` or `AZURE_OPENAI_RESOURCE` and choose the deployment with `--model`. |
| `omega login gateway --key-stdin [--gateway-url <url>]` / `omega login --device` | Future AGI AI Gateway session in `~/.omega/auth.json` (mode `0600`), giving one-key access to 39 frontier models |
| `omega login --provider <id> [--api-key <k> \| --oauth \| --device]` | Multi-provider keyring profile in `~/.omega/auth.json` (mode `0600`), with an API key or token also copied to `~/.omega/connect.json`; managed with `omega auth list \| providers \| switch \| remove \| refresh` |
| `omega auth status` | Nothing: it lists each Connect vendor's state in `~/.omega/connect.json` (and active Gateway config) without printing a secret |

`/login`, or Enter on **connect a model** at first launch, opens the menu below; Enter picks the highlighted row; digits `1`–`5` quick-pick a row:

In line mode, `/login` prints the commands to run in a shell (and `/login --json` lists every API key, OAuth, gateway, Console, and Claude Code command).

| Row | What it does |
| --- | --- |
| `1. Use an API key`, highlighted | A masked entry for a key from any supported provider |
| `2. Sign in with a subscription / OAuth` | Opens the per-provider picker leading with **Anthropic Claude Pro/Max (native subscription OAuth)** plus **Claude Pro/Max (via local Claude Code)**, the direct OAuth vendors (`anthropic`, `openai`, `openai-chatgpt`, `google`, `vertex`, `github-copilot`, `openrouter`, `xai`, `gitlab`, `qwen`, `moonshot`, `huggingface`, `opencode`, `snowflake-cortex`, `digitalocean`, `poe`), and **Azure OpenAI / AI Services (Azure CLI)**, displays each provider's available sign-in methods, and shows **only that vendor's own terms card** before starting OAuth |
| `3. Sign in to the Anthropic Console` | Opens the Console's API-keys page in your browser, then the same masked entry for the key you create there |
| `4. Future AGI AI Gateway` | Shows the one-key Future AGI AI Gateway login command (`omega login gateway --key-stdin --gateway-url <url>`) |
| `5. Reuse existing login` | Offers a read-only import of an existing Codex or Claude Code login into Omega's own store; it reports a clear error when neither credential is available |

## Subscriptions and OAuth

Anthropic Claude Pro/Max subscriptions sign in directly through the native OAuth PKCE flow (`omega login anthropic --oauth` or `omega login claude --oauth`) and can also import an existing Claude Code login read-only (`omega auth login --anthropic --reuse`). 16 vendors sign in directly with OAuth through `CONNECT_OAUTH_PROVIDERS`, including **Google Gemini / AI Ultra subscription (Sign in with Google)**, alongside BYOK API keys (39 cloud vendors and local `ollama`/`lmstudio`, 41 Connect vendors total) and Future AGI AI Gateway. Direct OAuth credentials refresh before expiry and on HTTP `401`, and `omega auth status` never prints them raw. The [local Claude Code bridge](#your-claude-subscription-through-claude-code) remains available as `omega login claude-code`.

| Vendor | Method & command | Plan / program | Data & terms notes | Headless / SSH / CI | Alternatives |
| --- | --- | --- | --- | --- | --- |
| **Anthropic** (`anthropic`) | `omega login anthropic --oauth` or `omega login claude --oauth` (PKCE; `--device` uses code-paste) | Claude Pro / Max (native subscription OAuth) | Uses Anthropic's official OAuth flow and sends the subscription bearer token with the required OAuth beta. | Open the printed authorization URL on any browser and paste the returned code, or use `--browser` for loopback PKCE. | `omega login anthropic --api-key`, `omega login claude-code`, Gateway |
| **Anthropic Claude Code** (`anthropic`, import) | `omega auth login --anthropic --reuse` or `/login` → Reuse existing login; reads `~/.claude/.credentials.json` or the macOS `Claude Code-credentials` Keychain item read-only | Anthropic Claude Code subscription OAuth | Copies the existing Claude Code OAuth credential into Omega's own store; the source file and Keychain item are never modified; plan-billed. | Set `CLAUDE_CONFIG_DIR` to the Claude Code config directory when it is not `~/.claude`. | `omega auth login --anthropic --oauth`, `omega login claude` (metered API key), Gateway |
| **Claude Code local binary** (`claude-code`) | Select the local Claude Code route in `/login`, then `omega chat --backend claude-code` | Claude Pro / Max (local CLI) | Runs your unmodified local `claude` CLI directly; Omega reads and stores no Claude OAuth token; plan-billed. | Run `claude auth login --claudeai` on the host before `omega chat --backend claude-code`. | `omega auth login --anthropic --reuse`, `omega login claude`, Gateway |
| **OpenAI** (`openai`) | `omega login openai --oauth` (PKCE on `localhost:1455/auth/callback` or `--device` RFC 8628) | Sign in with ChatGPT (Plus / Pro) | OpenAI ChatGPT subscription terms and plan rate limits; may be region-gated; plan-billed. | Auto-defaults to device-code flow over SSH/CI/containers. | `--api-key`, `omega auth login --openai --reuse`, Gateway |
| **OpenAI ChatGPT subscription** (`openai-chatgpt`) | `omega login openai-chatgpt --oauth` (PKCE on an ephemeral `127.0.0.1/auth/callback`) | Sign in with ChatGPT (token sharing) | A user-registered Omega client receives a token-sharing scope and follows OpenAI ChatGPT subscription terms and plan rate limits. | Use `--headless` to print a PKCE URL and paste the callback URL. | `omega login openai --api-key`, Gateway |
| **Google** (`google`) | `omega login google --oauth` (Sign in with Google PKCE S256 on `http://127.0.0.1:<port>/oauth2callback`, or headless code paste at `https://codeassist.google.com/authcode`; `--reuse` imports `~/.gemini/oauth_creds.json` read-only) | Gemini / AI Ultra subscription | Official Google OAuth client; usage follows Google's Gemini subscription terms and plan limits. | Auto-defaults to code-paste over SSH, CI, and containers. | `--api-key`, `--backend vertex`, Gateway |
| **Google Vertex AI** (`vertex`) | `omega auth login --vertex --adc` (imports `${CLOUDSDK_CONFIG:-~/.config/gcloud}/application_default_credentials.json` read-only) | Google Cloud Vertex AI | Uses the official gcloud ADC authorized-user refresh token and the selected Google Cloud project; no service-account key is required for this sign-in. | Run `gcloud auth application-default login` first; Omega refreshes the imported token at expiry. | service-account key file, Gateway |
| **GitHub Copilot** (`github-copilot`) | `omega login github-copilot --oauth` (`github.com/login/device`; `--browser` for PKCE) | GitHub Copilot (Individual / Business / Enterprise) | GitHub Copilot terms and org policies; supports GHE via `--enterprise-url` or `GH_HOST`. | Device-code default everywhere (desktop, SSH, CI, containers). | `--api-key` (`GITHUB_TOKEN`), Gateway |
| **Azure OpenAI / AI Services** (`azure`) | `omega auth login --azure --reuse --resource <name>` (reads `az account get-access-token` read-only) | Microsoft Entra ID via Azure CLI | Sends the Azure CLI Entra bearer token to your Azure OpenAI or AI Services resource; usage follows your Azure subscription and resource configuration. | Run `az login` on the host first and set `AZURE_OPENAI_ENDPOINT` or `AZURE_OPENAI_RESOURCE`. | `--api-key` (`AZURE_OPENAI_API_KEY`), Gateway |
| **OpenRouter** (`openrouter`) | `omega login openrouter --oauth` (OAuth PKCE via `openrouter.ai/auth` → `openrouter.ai/api/v1/auth/keys`) | OpenRouter account (PKCE → user-owned API key) | Exchanges the code for a user-owned OpenRouter API key stored mode `0600`, billed to your OpenRouter balance. | Auto-defaults to manual PKCE code-paste over SSH/CI/containers. | `--api-key`, Gateway |
| **xAI** (`xai`, `grok`) | `omega login xai --oauth` (`auth.x.ai/oauth2/device/code`; `--browser` for PKCE) | xAI Grok (SuperGrok / X Premium) | xAI consumer subscription terms and rate limits; OAuth routes through `cli-chat-proxy.grok.com/v1`. | Device-code default everywhere. | `--api-key` (`api.x.ai/v1`), Gateway |
| **GitLab Duo / Agent Platform** (`gitlab`) | `omega login gitlab --oauth` (PKCE on `http://127.0.0.1:8080/callback`) | GitLab Duo / Agent Platform | GitLab OAuth uses the `api` scope and routes requests through GitLab's AI gateway. Supports self-managed GitLab with `--enterprise-url` or `GITLAB_INSTANCE_URL`, which exits `2` without your own client ID; the public client is used on gitlab.com. | Browser PKCE on desktop; register a public OAuth app with the exact callback and set `GITLAB_OAUTH_CLIENT_ID` for self-managed instances. | `--api-key` (`GITLAB_TOKEN`), Gateway |
| **Qwen Code** (`qwen`) | `omega login qwen --oauth` (`chat.qwen.ai/api/v1/oauth2/device/code`) | Qwen Code subscription | Qwen terms; routes OAuth inference to `api.qwen.ai/compatible-mode/v1` (default model `qwen3.8-max`). | Device-code default everywhere. | `--api-key` (`DASHSCOPE_API_KEY`), Gateway |
| **Moonshot** (`moonshot`, `kimi`) | `omega login moonshot --oauth` (`auth.kimi.com/api/oauth/device_authorization`) | Kimi Code | Moonshot subscription terms; routes OAuth inference to `api.kimi.com/coding/v1` (default model `kimi-for-coding`). | Device-code default everywhere. | `--api-key` (`api.moonshot.ai/v1`), Gateway |
| **Hugging Face** (`huggingface`, `hf`) | `omega login huggingface --oauth` (`huggingface.co/oauth/device`, scope `inference-api`) | Hugging Face Inference | Hugging Face terms; routes to `router.huggingface.co/v1`. | Device-code default everywhere. | `--api-key` (`HF_TOKEN`), Gateway |
| **OpenCode** (`opencode`) | `omega login opencode` or `omega login opencode --oauth` (`opencode.ai/console/auth/device/code`) | OpenCode Console | OpenCode terms; captures org ID and routes OAuth inference through `opencode.ai/inference/openai/v1`. | Device-code default everywhere. | `--api-key` (`opencode.ai/zen/v1`), `omega login opencode --reuse`, Gateway |
| **Snowflake Cortex** (`snowflake-cortex`) | `omega login snowflake-cortex --oauth --account <account>` (PKCE on an ephemeral `127.0.0.1:/` callback) | Snowflake Cortex account | Uses Snowflake's account-scoped OAuth endpoint and refreshes the stored token; `SNOWFLAKE_ACCOUNT` can replace `--account`. | Auto-defaults to code-paste over SSH/CI/containers; set the account env var or pass `--account`. | `--api-key` (`SNOWFLAKE_CORTEX_PAT`), Gateway |
| **DigitalOcean GenAI** (`digitalocean`) | `omega login digitalocean --oauth` (browser sign-in on `http://localhost:1456/auth/callback`, scopes `genai:read` and `inference:query`) | DigitalOcean GenAI (subscription OAuth) | Routes GenAI inference through DigitalOcean's Gradient AI platform; usage follows your DigitalOcean account, subscription and service limits; `omega auth logout digitalocean` revokes the token. | There is no code to paste: open the printed URL in a browser that can reach this machine's `localhost:1456`, or use an access token. | `--api-key` (`DIGITALOCEAN_ACCESS_TOKEN`), Gateway |
| **Poe** (`poe`) | `omega login poe --oauth` (Poe PKCE on a loopback callback) | Poe account (PKCE → user-owned API key) | Exchanges the authorization code for a Poe API key stored mode `0600`; usage follows your Poe account terms and the key's expiry. | Use `--headless` to paste the callback code over SSH/CI/containers. | `--api-key` (`POE_API_KEY`), Gateway |

Each OAuth vendor shows **only its own** terms notice before sign-in and records acceptance per vendor. In non-interactive shells, `--yes` alone is refused; pass `--accept-subscription-terms` explicitly:

<!-- verified-by: packages/cli/src/connect/oauth-providers.test.ts -->
```bash
omega auth login --openai --oauth --device --accept-subscription-terms
```

`--oauth` for an unsupported vendor (such as `omega auth login --groq --oauth`) exits `2` before any terms prompt with `OAuth sign-in isn't available for <vendor>; use \`omega login <vendor> --api-key\`.`. `omega auth status` shows redacted state and `omega auth logout <vendor>` removes a stored credential; see [`omega login`](../reference/cli/login.md) and [`omega auth`](../reference/cli/auth.md).

In full-screen chat, `/getstarted` opens the setup wizard with the same sign-in menu. A failed sign-in or setup step shows its reason; `--demo` refuses every menu choice before any sign-in. `/model` switches the model or the provider:

| `/model` | What happens |
|---|---|
| `/model <provider>/<model>` or `/model <provider>` in line mode | The chat moves to that provider, with the conversation. |
| Any other `/model <name>` in line mode | The model changes on the current backend, or the chat moves to the maker the id names, such as Anthropic for `claude-opus-5-5`, when you set it up. |
| On a backend that keeps every id at launch ([Pick a backend](#pick-a-backend)) | It keeps it here too, however the chat was started: also with a gateway sign-in, `OMEGA_CHAT_LIVE` or `--model <provider>/<model>`. Leave OpenRouter, GitHub Copilot or Vertex AI with the provider's name alone. `/model <provider>` alone also goes back to a provider this chat was on, from each of these backends, except `mistral` and `qwen`: a local model may be called that. |
| On `claude-code` | The chat keeps the model it was started on: `/model <name>` answers `not-switchable`. |
| On GitHub Copilot | It also takes GPT, Claude, Gemini and Grok ids that Omega does not list for it. |
| On a ChatGPT sign-in in line mode | The chat stays on it for every OpenAI model, and `/model openai` alone moves to the API key. |
| An id alone after the chat went to another provider, as in `/model gpt-4o` | The chat comes back to the ChatGPT or GitHub Copilot sign-in or the API key it was on. The full-screen chat does the same, also to Claude Code, for an id the provider lists or this chat asked there. In line mode the exact id it asked before, such as `openai/gpt-4o` on OpenRouter, goes back there too. Omega remembers this only while it runs: in a chat opened again with `--continue` or `--resume`, name the provider, as in `/model github-copilot`. |
| An OpenAI id when the chat was on neither the sign-in nor the API key since Omega started | In line mode it goes to a stored ChatGPT sign-in; in the full-screen chat, one that the API key and the sign-in both list goes to the key. |
| Tools, images and the model list | They differ by route: see [what works on each route](#what-works-on-each-route). |

A turn on a ChatGPT account login (Codex) has no dollar figure in `/cost`, whatever the model: it is `billed by your plan, not per token`, so a USD budget cannot count it, as the chat says ([Costs in the terminal chat](../production/cost-and-budgets.md#costs-in-the-terminal-chat); [additional interactive check calls and the `--lean` alternative](index.md#answer-display-and-check-calls)).

<details><summary>Source</summary>

The login methods, five-choice picker and pairing flow are `packages/cli/src/auth-command.ts:574-714`, `:2001-2011`. Pairing approves through a store under the Omega home, and the approval link needs `OMEGA_PAIR_URL_BASE` (`packages/cli/src/chat/pair-login.ts:6-24`, `packages/cli/src/chat/pair-login.ts:609`). `omega login claude` opens the Console and reads the key at `packages/cli/src/auth-claude-routes.ts:69-90`, and `omega login --reuse` checks for Claude Code at `packages/cli/src/auth-claude-routes.ts:103-113`. The acknowledgment gate runs before the ChatGPT subscription login, `packages/cli/src/auth-command.ts:2018-2049`; it wraps the warning with `formatSubscriptionTermsNotice` (`packages/cli/src/auth-command.ts:2024-2054`). The chat's menu rows and their order: `packages/cli/src/chat/tui/components/AuthOverlay.tsx:83-109`, and with a saved login found, `packages/cli/src/chat/tui/components/AuthOverlay.tsx:124-154`. The terms card and its keys: `packages/cli/src/chat/tui/components/AuthOverlay.tsx:501-556`, shown at `packages/cli/src/chat/tui/App.tsx:6173-6181`; the unoffered ChatGPT row’s retained handler asks through it and prints the browser line only after it, `packages/cli/src/chat/tui/App.tsx:6912-6923`. The chat answers the gate's question from the card (`packages/cli/src/chat/tui/oauth-login-relay.ts:65-111`) in `packages/cli/src/chat/tui/live-controller.ts:15769-15803`. The subscription OAuth clients, Anthropic's first, are `CONNECT_OAUTH_PROVIDERS` (`packages/cli/src/connect/providers.ts:130-495`), and a stored Anthropic OAuth token is used, not skipped (`packages/cli/src/connect/store.ts:594-597`, `packages/cli/src/connect/backend.ts:1488-1510`); `/getstarted` connects a model without claiming to reuse a login (`packages/cli/src/chat/help-text.ts:34`). A route built for a subscription login is plan-billed, and the ChatGPT account endpoint is by its endpoint (`packages/cli/src/providers/resolve-selection.ts:572-573`, `packages/cli/src/providers/resolve-selection.ts:619-652`).

</details>

## Your Claude subscription through Claude Code

`omega chat --backend claude-code` (terminal chat) and `omega code-worker chat --provider claude-code` (coding tasks) run your own unmodified `claude` CLI under your Claude account. Claude Code contacts Anthropic directly; Omega keeps no Claude token. `omega login --reuse`, `omega login claude-code` and `omega login`'s first choice check sign-in with `claude auth status --json` (running `claude auth login --claudeai` if needed) and make `claude-code` the default backend when none is set.

Sign in with `claude`, then allow project-file edits:

<!-- verified-by: examples/docs/chat/ch1/claude-code-route.test.ts -->
```bash
omega code-worker chat --provider claude-code --task "Fix the failing test in tests/greet.test.mjs" --sandbox-root . --permission-mode acceptEdits --allow-accept-edits
```

Omega does:

- It finds `claude` on your `PATH`, or takes the file `--claude-bin <path>` names. Without it, the command runs nothing and says to install Claude Code or run `omega login claude` for an API key.
- It starts `claude -p --output-format json --permission-mode <mode>` in the sandbox root (`--sandbox-root` or `--cwd`; by default the current directory) and writes the task to its standard input. `--model` and `--max-turns` are passed to Claude Code.
- It removes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from Claude Code's environment, so it uses your sign-in, not a key.
- It prints the result Claude Code reports. `--json` prints the whole run (`omega-claude-code-worker-run/v0`), with its `status`: `success`, `refused` or `failed`. `--out <file>` also writes it. The exit code is 0 for `success` and 1 otherwise, with Claude Code's own message.

Claude Code asks before using some tools, and in this run nobody answers. `--permission-mode` sets what it may do without asking; the descriptions are Claude Code's own:

| `--permission-mode` | Claude Code's description | Opt-in it also needs |
| --- | --- | --- |
| `default`, when you name none | standard behavior, prompts for dangerous operations | none |
| `plan` | planning mode, no actual tool execution | none |
| `dontAsk` | don't prompt for permissions, deny if not pre-approved | none |
| `acceptEdits` | auto-accept file edit operations | `--allow-accept-edits` |
| `bypassPermissions` | bypass all permission checks | `--allow-bypass-permissions` |

Mode and opt-in come only from this command line, never the environment, config or profile. Omega always passes `--permission-mode`, never `--dangerously-skip-permissions`. `plan` and `dontAsk` need no opt-in; `dontAsk` denies tools not pre-approved. Missing or mismatched mode/opt-in and unknown modes are usage errors. `auto` is refused because its classifier approves calls outside Omega's gate.

When Claude Code refuses a tool call, the run is `refused`, not `success`. The command exits 1 and lists each call in the `permission_denials` of Claude Code's result, with the flags of the wider mode it names:

| The run's mode | A refused `Edit`, `MultiEdit`, `Write` or `NotebookEdit` inside the sandbox root | Any other refused call |
| --- | --- | --- |
| `default`, `plan` or `dontAsk` | `--permission-mode acceptEdits --allow-accept-edits` | `--permission-mode bypassPermissions --allow-bypass-permissions` |
| `acceptEdits` | `--permission-mode bypassPermissions --allow-bypass-permissions` | `--permission-mode bypassPermissions --allow-bypass-permissions` |
| `bypassPermissions` | none | none |

Both given and real paths can establish sandbox-root membership; pathless edits count too. Claude Code can still refuse through deny rules, hooks or protected paths. Other refused-call input, such as `Write` text, stays hidden.

Claude Code runs its own agent loop and tools, so the route refuses the Omega runtime's other code-worker flags. A value flag with no value or given twice, and both `--sandbox-root` and `--cwd`, are usage errors.

> [!NOTE]
> This route reads and stores no credentials. [Subscriptions and OAuth](#subscriptions-and-oauth) has native Anthropic OAuth and the read-only import of a Claude Code login; `omega login claude` takes an Anthropic Console API key.

<details><summary>Source</summary>

The route's flags and their usage errors: `packages/cli/src/code-worker-claude-code-route.ts:77-116`; the permission mode and opt-ins, from the command line only: `packages/cli/src/code-worker-claude-code-route.ts:125-148`; the run and its exit code: `packages/cli/src/code-worker-claude-code-route.ts:159-205`; the text report and its refusal lines: `packages/cli/src/code-worker-claude-code-route.ts:207-239`. The route is reached from `packages/cli/src/code-worker-command.ts:1450-1456`. The `--flag=value` form refused: `packages/cli/src/code-worker-equals-form.ts:35-59`; a `--spend-*` flag checked by the spend reader where the run reaches it, and refused with exit 2 elsewhere: `packages/cli/src/code-worker-equals-form.ts:61-144`. Both are checked before any subcommand runs at `packages/cli/src/code-worker-command.ts:243-250`, after `help` at `packages/cli/src/code-worker-command.ts:238-241`, and in the REPL's slash commands but `/fresh` at `packages/cli/src/code-worker-repl-command.ts:325-335`, after `/help` at `packages/cli/src/code-worker-repl-command.ts:316-324` (the slash commands: `packages/cli/src/code-worker-repl-command.ts:402-403`); `/exit` and `/quit` with an argument: `packages/cli/src/code-worker-repl-command.ts:203-216` and `packages/cli/src/code-worker-repl-command.ts:407-418`. A refusal names a flag or a command only by a name the CLI or the REPL declares, and text glued to such a name by that name; any other flag is an unrecognised option and its position, the subcommand being argument 1, and no character of any other name is shown. An environment variable is named only when it is shaped like one: `packages/cli/src/code-worker-refusal-names.ts:17-131`; the declared names: `packages/cli/src/code-worker-declared-flags.ts:12-123`, `packages/cli/src/code-worker-repl-command.ts:404-405`, and the subcommands `omega code-worker` names: `packages/cli/src/code-worker-equals-form.ts:89-104`. An unknown `--provider` is refused with exit code 2 and the known names (and the closest when one is close), without showing the name given; one with no name after it and `--provider=<name>` exit 2 too, as the command starts and when the provider is built: `packages/cli/src/code-worker-provider-names.ts:16-67`, `packages/cli/src/code-worker-equals-form.ts:132-133`, `packages/cli/src/code-worker-provider-setup.ts:131`, the closest names `packages/cli/src/provider-name-refusal.ts:56-71`. An error about a file a flag names still names the file (`--task-file`, `--claude-bin`, "`<path>` must contain a JSON object"), and a name of capitals, digits and `_` given to `--api-key-env` or `--server-api-key-env` is shown. A permission mode the route does not run is refused without repeating it: `packages/code-worker-adapter/src/claude-code-worker.ts:145-161`. A slash command with an unclosed quote: `packages/cli/src/code-worker-repl-command.ts:309-312`, `packages/cli/src/code-worker-repl-command.ts:420-432` and `packages/cli/src/code-worker-repl-command.ts:676-745`. The `--spend-*` flags read in either form: `packages/cli/src/code-worker-spend-argv.ts:193-244`. `omega login --reuse` and the menu's first choice: `packages/cli/src/auth-claude-routes.ts:97-169`. Finding `claude`, the modes and their opt-ins (`auto` refused), its arguments and its environment: `packages/code-worker-adapter/src/claude-code-worker.ts:84-195`. The `permission_denials` it reads: `packages/code-worker-adapter/src/claude-code-worker.ts:197-256`. The run's status, the wider mode each refused call names, the refusal lines, and the run: `packages/code-worker-adapter/src/claude-code-worker.ts:294-493`. The mode descriptions in the table are the ones Claude Code 2.1.307 gives for its own `--permission-mode` values. `--provider anthropic --auth-mode oauth` refused: `packages/cli/src/code-worker-provider-setup.ts:193-202`. A stored Anthropic OAuth token is used, not skipped: `packages/cli/src/connect/store.ts:594-597`, `packages/cli/src/connect/backend.ts:1488-1510`. `omega auth logout --claude-token` asking first: `packages/cli/src/auth-command.ts:1012-1081`, `packages/cli/src/auth-claude-routes.ts:220-287` and `packages/cli/src/connect/store.ts:341-365`. An Anthropic API key stored over it only after asking: `packages/cli/src/auth-claude-routes.ts:289-337`, used at `packages/cli/src/auth-command.ts:1974-1980` and `packages/cli/src/setup-command.ts:466-474`; the chat stores the key without asking: `packages/cli/src/chat/auth-actions.ts:187-211`.

</details>

## Use a model on your machine or your own endpoint

`--backend ollama` and `--backend lmstudio` use those servers' default local ports and no key. For any other OpenAI-compatible server (vLLM, LiteLLM, llama.cpp, a gateway your team runs, or Ollama on another port), use `--backend gateway`:

<!-- verified-by: examples/docs/chat/ch1/local-model.test.ts -->
```bash
export OMEGA_MODEL_BASE_URL=http://127.0.0.1:8000/v1 OMEGA_MODEL=qwen3 OMEGA_MODEL_API_KEY=local
omega chat --backend gateway
```

The test runs a scripted model on a loopback port in place of your server. Asked to summarize the README, it called `file_read`, then answered. The script prints the tool results, the reply and what the endpoint received:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/local-model.ts timeout=90 -->
```text
tool   file_read -> ok (read 2 lines)
reply  The billing service issues invoices every Monday.

What the endpoint received:
  requests with tools: 2  model=qwen3  stream=true
  tools offered: file_list, file_read, file_write, file_delete, file_move, shell, grep, find_files, edit_file, shell_output, shell_kill, web_search, web_fetch, tool_search, remember, recall
  request 2 carries the tool result: true
```

The endpoint gets streaming Chat Completions requests with the chat's system prompt and core tools, and the second request carries the file the tool read ([when the terminal shows the answer](index.md#answer-display-and-check-calls)). The model must support tool calls.

`/cost` gives a turn on this backend a dollar figure only when the endpoint reports each call's cost, as the Future AGI gateway does ([Costs in the terminal chat](../production/cost-and-budgets.md#costs-in-the-terminal-chat)).

List several endpoints, each with its own id, in the file named by `OMEGA_PROVIDERS_FILE`. Each entry's `kind` is `openai-compatible` or `anthropic`; its `apiKeyEnv` names a variable that must be set, even to a dummy value:

<!-- include: examples/docs/chat/ch1/custom-providers.json#L1-L13 -->
```json
{
  "providers": [
    {
      "id": "team-vllm",
      "label": "Team vLLM",
      "kind": "openai-compatible",
      "baseUrl": "http://127.0.0.1:8000/v1",
      "apiKeyEnv": "TEAM_VLLM_KEY",
      "defaultModel": "qwen2.5-coder-32b",
      "models": ["qwen2.5-coder-32b"]
    }
  ]
}
```

Then `TEAM_VLLM_KEY=... omega chat --backend team-vllm` uses it ([Pick a backend](#pick-a-backend)). An id that names a built-in vendor is ignored.

`omega providers add --openai-compatible <base-url> --auth-env <NAME> --discover` (TUI: `/provider add`) writes such an endpoint and its models to `~/.omega/models.json` instead ([Edit the model and provider list](../components/models-and-providers.md#edit-the-model-and-provider-list)).

<details><summary>Source</summary>

The local vendors are keyless with default base URLs, `packages/cli/src/connect/vendor-metadata.ts:187-205`; Ollama's follows `OLLAMA_HOST`, `packages/cli/src/connect/backend.ts:1298-1300`. `gateway` builds core's `gatewayModel` (`packages/core/src/framework.ts:4426-4437`), a Chat Completions provider, and refuses to start without `OMEGA_MODEL_BASE_URL`, `packages/cli/src/chat/backend-resolution.ts:418-431`; the chat asks for each call's cost and reads it from a stream's final chunk or a reply's `x-agentcc-cost` header (`packages/cli/src/chat/gateway-billed-cost.ts:117-149`, `packages/cli/src/chat/gateway-billed-cost.ts:236-316`). The providers file path is `packages/cli/src/chat/custom-providers/path.ts:4-10`; its entries are validated by `packages/cli/src/chat/custom-providers/normalize.ts:40-73`, and reserved vendor ids are skipped at `packages/cli/src/chat/custom-providers/load.ts:57-68`.

</details>

## Save a default for a project

Run `omega setup` to find a saved credential, enter a key, or save a local model ([details](slash-commands.md#pick-a-model)). In a script, check the answers before applying them:

<!-- verified-by: examples/docs/chat/ch1/backends.test.ts -->
```bash
omega setup --answers '{"backend":"ollama","model":"qwen3"}' --dry-run --check
omega setup --answers '{"backend":"ollama","model":"qwen3"}' --apply --check --yes
```

The dry run prints the proposed `.omega/chat.config.json` and its checks; `--apply` writes the file only after the required checks pass. From then on, `omega chat` there uses the saved backend. A `/model` switch typed at a terminal also writes it; one from a pipe or `-p` does not.

First full-screen launch in an unconfigured project opens six steps: welcome, sign in, pick AI, connect tools, learn project, done. Slash commands work on these screens as in the chat. With no AI model connected, the box at the top says so and names `/login`. The first screen also lists sign-ins of Codex, Claude Code or a GitHub Copilot editor found on this machine; Omega reads one only when you choose its row and press Enter. While this screen is open, a sign-in finished in another window is added as a row. It stays closed with `--backend`, `--no-onboarding`, `--demo`, usable stored credentials or a prior dismissal. The last step ticks what this chat has already done. `/getstarted` or `--onboarding` reopens it. Quick setup names the model it uses: your connected choice, or the recommended one. `omega doctor` checks setup read-only and names a found sign-in that Omega has not used yet by its kind.

<details><summary>Source</summary>

`omega setup` and its headless flags: `packages/cli/src/setup-command.ts:164-178`. When the wizard opens: `shouldOnboard`, `packages/cli/src/chat/tui/entry.tsx:566-596`, with the stored credential checked at `packages/cli/src/chat/tui/entry.tsx:699-710` and `packages/cli/src/connect/store.ts:599-604`. Its steps: `packages/cli/src/chat/onboarding-steps.ts:24-32`.

</details>

### Pipe answers to the setup wizard

| What to run | What you see and what to do |
| --- | --- |
| From the project directory, run `omega chat --no-tui < setup-input.txt`. Start the file with `/setup wizard`, then supply one non-secret answer per question in display order. A blank line accepts the displayed default. | Look for `Setup · foreground`. To save `.omega/chat.config.json`, put `yes` at `Write this config (yes\|no) [no] ›`, followed by `/exit` on its own line. A successful write prints `setup wizard: wrote project config`. |
| Run `omega chat --no-tui` and type `/setup wizard` to check the question order before retrying. | `setup wizard: not written (declined).` means input ended before confirmation or did not approve the write. Correct the input file or use the answer-file commands above. Omit `--json`: it reports `commandError.reason: "unsupported-json-mode"` for `/setup wizard` instead of reading answers. |

## Use Vertex AI

`--backend vertex` authenticates with a Google Cloud service-account key file, not a login or API key. Set `OMEGA_VERTEX_CREDS`, and `GOOGLE_CLOUD_PROJECT` only if the file lacks `project_id`. The first nonblank path wins (`OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA`, `GOOGLE_APPLICATION_CREDENTIALS`); an invalid file does not fall through to another account. Chat verification and setup smoke checks use the same order.

The chat also uses Vertex AI when no backend is named anywhere and one of those variables is set. It says so on stderr, naming the variable and the project it bills, and `--backend echo` keeps it offline:

<!-- verified-by: examples/docs/chat/ch1/chat.live.test.ts -->
```text title="Recorded by the live test with a real key, not by CI"
omega: no --backend given, so chat is using Vertex AI (gemini-3.5-flash) because GOOGLE_APPLICATION_CREDENTIALS is set; this bills Google Cloud project "<your project>". Pass --backend echo to stay offline.
```

> [!CAUTION]
> The implicit route bills the Google Cloud project in the key file. `GOOGLE_APPLICATION_CREDENTIALS` is often set for other tools, so name a backend (or `echo`) when you do not want that.

<details><summary>Source</summary>

The notice is `vertexHouseDefaultNotice`, `packages/cli/src/chat/backend-resolution.ts:157-171`, written when the implicit route resolves at `:275-307`. An unreadable key falls through to the other backends rather than failing (`:300-306`). Verification and setup smoke credential checks use the shared resolver in `packages/cli/src/chat/provider-catalog.ts:63-74`.

</details>

## How it behaves under failure

A missing credential does not end the process: the chat opens in setup mode, says what failed and what to set, and sends nothing until you connect a model and type `/retry-start` or, in full screen, `/model <provider> <model>`. When input ends before the chat starts, as in a script, it exits 1; `/exit` exits 0. Unknown backend and vendor names exit 2. `omega login` refuses an unknown vendor before it writes anything, and a key prompt it cannot show:

<!-- verified-by: examples/docs/chat/ch1/setup-failures.test.ts -->
```bash
echo "hello" | omega chat --backend openai --no-tui
omega login nosuch --api-key
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/setup-failures.ts timeout=90 -->
```text
$ echo "hello" | omega chat --backend openai --no-tui    # after the banner
  ⚠ Omega can't chat yet: openai could not start — No openai credential found.
  Fix: run `omega setup` in another terminal, then type /retry-start here.
  While you wait: /now --json shows this session · /help lists what still works · /exit quits.
  Details: startup-auth-failure — /setup --json has the full report.

  Message not sent: Omega isn't connected to an AI model yet.
  Fix: run `omega setup` in another terminal, then type /retry-start here.
  (/help shows what still works · /exit quits)
(exit 1)

$ omega login nosuch --api-key
Unsupported vendor 'nosuch'. Nothing was written; your stored credentials are unchanged.
Supported vendors: anthropic (claude) · openai (codex, gpt) · openai-chatgpt (chatgpt-subscription) · google (gemini) · groq · openrouter · poe · xai (grok) · deepseek · mistral · qwen (dashscope, alibaba, tongyi) · moonshot (kimi) · zai (glm, zhipu) · nvidia (nim, nemotron) · together (togetherai) · fireworks (fireworksai) · cerebras · perplexity (pplx, sonar) · ollama · lmstudio (lm-studio, lms) · huggingface (hf) · baseten · nebius · upstage (solar) · ai21 (jamba) · siliconflow · sarvam · deepinfra (deep-infra) · sambanova (sambanova-cloud) · aimlapi (aiml) · clova (naver, clovastudio, hyperclova) · featherless · telnyx · apertis · doubleword · github-copilot (copilot, github) · snowflake-cortex · opencode · azure (azure-openai, azure-ai) · gitlab · digitalocean (do-genai, do-ai) · vertex (vertex-ai, gcp-vertex)
Example: omega login anthropic --api-key  (prompts for the key without putting it on the command line; for a custom endpoint, run omega providers add --openai-compatible <url> --key-stdin)
(exit 2)

$ omega login groq --api-key < /dev/null    # no terminal to type the key into
No API key provided. Pipe it in with --key-stdin, or run this in a terminal, which asks for it with hidden input.
(exit 1)
```

- **A prompt given as an argument**, as in `omega chat --model openai:gpt-6-luna "hello"`, gets no setup mode: it is one turn, which prints what failed and the fix, says the message was not sent, and exits 1 (2 for an unknown backend).
- **A wrong key** is not checked at launch: the first message gets the vendor's own error, such as a 401, and `/retry` resends it once the key is fixed. For a provider you added, the message also names its address and the fix: the variable, or `/provider rotate <account>` for a stored key.
- **A prompt given as an argument that fails after the launch**, from a wrong key, a model the server does not have or a server that is down, prints the vendor's error and the fix once, keeps the message in the session, names the command that reopens it, and exits 1.
- **A model id the catalog does not know** is refused at launch ([message and fix](slash-commands.md#a-model-id-the-catalog-does-not-know)).
- **A local server that is not running** resolves at launch, and the first message fails with a connection error.
- **`--backend gateway` without `OMEGA_MODEL_BASE_URL`** opens in setup mode instead of calling a placeholder URL.

<details><summary>Source</summary>

Setup mode and the held message: the `setupRequired` record and the startup block, built when resolution fails in `packages/cli/src/chat/backend-resolution.ts:195-538`. The unknown-model refusal: `packages/cli/src/chat/backend-resolution.ts:310-366`. Keyless local servers resolve without contacting the server: `packages/cli/src/connect/backend.ts:1235-1246`. The unknown-vendor refusal, exit 2 and the closest vendors: `packages/cli/src/auth-command.ts:623-627`, `packages/cli/src/connect/vendor-argument.ts:128-153`, which shows the name unless it may be a key: `packages/cli/src/provider-name-refusal.ts:73-102`. An interactive or piped chat with an unknown backend exits 2 before it starts: `packages/cli/src/chat-command/unknown-backend-refusal.ts:27-64`. A prompt given as an argument skips setup mode: `packages/cli/src/chat-command/startup.ts:134-144`, and exits 2 for a backend the chat does not know: `packages/cli/src/chat/startup-runtime.ts:746-753`. Its turn failure, the fix and the resume command: `packages/cli/src/chat/one-shot-turn-failure.ts:107-175`.

</details>

## Limits

> [!WARNING]
> **Limits.**
>
> - `omega providers add` writes `~/.omega/providers.json` in its own format and replaces a custom providers list kept in the same file.
>
>   Keep custom providers in another file named by `OMEGA_PROVIDERS_FILE`.
>
> - LM Studio uses a fixed local port, Ollama `OLLAMA_HOST`; for another LM Studio address use `--backend gateway`.
>
> - Without a method flag, `omega login <vendor>` opens the Anthropic Console API-keys page for `anthropic` (`claude`), defaults to `--reuse` for `azure`, defaults to `--oauth` for `github-copilot`, `opencode`, `openai-chatgpt`, and `gitlab`, and defaults to `--api-key` for every other vendor.
>
> - Amazon Bedrock has no `omega login`: use `omega chat --backend bedrock --model <id>` with AWS credentials ([AWS Bedrock](../integrations/models/aws-bedrock.md)).
> - `azure` takes an API key, or your Azure sign-in with `omega auth login --azure --reuse`.
>
> - `omega code-worker chat --provider claude-code` runs the local code worker, while `omega chat` reaches Claude through an Anthropic API key, [native OAuth](#subscriptions-and-oauth) or your local Claude Code CLI (`--backend claude-code`).
>
>   CI runs no real Claude Code: tests use a stand-in, so its mode descriptions and `permission_denials` are unverified.
>
> - The two credential files ([Log in](#log-in)) exist by design; `auth.json` holds the Future AGI AI Gateway sessions of `--device` and `omega login gateway`. `omega auth remove <provider>` leaves the copy that `--provider` put in `connect.json`; `omega auth logout <vendor>` removes both.
>
> - The `google` backend reads `GEMINI_API_KEY`. Without it, and with no Google key or sign-in saved, it reads `GOOGLE_API_KEY`. That name may belong to another Google service, so with no provider chosen any other provider's key comes first.
>
## Related

<!-- cards cols=3 -->
- [Models and providers](../components/models-and-providers.md): the same vendors from code, with `vendor:model` strings.
- [The omega CLI](../get-started/cli.md): `setup`, `login`, `doctor` and the other command families.
- [Use a local model](../how-to/models/use-a-local-model.md): Ollama, LM Studio and vLLM from code.
<!-- /cards -->

## Next steps

<!-- cards cols=3 -->
- [The terminal agent](index.md): routes, teams and the task tree.
- [Sessions and context](sessions-and-context.md): resume, rewind, compact, and what the model sees.
- [Approvals and safety](approvals-and-safety.md): what the agent may do on its own.
<!-- /cards -->
