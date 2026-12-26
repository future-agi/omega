# Route a deployed agent's model calls through a gateway
<!-- page: type=reference status=ready applies-to=cli -->

Set the model SDK's base URL in the **deployment configuration**, and make sure the bridge selects that environment name for its Python child. Configuring a value on the container alone does not make it available to every agent process. The model SDK still owns the provider protocol, authentication and request path.[^cli][^environment]

Execution of the gateway-routing fixtures is pending. The source and examples below describe the configuration contract; they are not a claim of a successful deployment, live inference or an actual Future AGI gateway-service test.

## Choose the SDK-compatible endpoint

| Agent | URL variable | Credential variable | Automatic selection |
| --- | --- | --- | --- |
| Claude Agent SDK for Python | `ANTHROPIC_BASE_URL` | `ANTHROPIC_API_KEY` | Key is required; base URL is optional. |
| Pydantic AI using an Anthropic model | `ANTHROPIC_BASE_URL` | `ANTHROPIC_API_KEY` | Both are optional environment declarations; the selected model checks its credential when used. |
| Pydantic AI using an OpenAI model | `OPENAI_BASE_URL` | `OPENAI_API_KEY` | Both are optional environment declarations; the selected model checks its credential when used. |
| OpenAI Agents SDK | `OPENAI_BASE_URL` | `OPENAI_API_KEY` | Key is required for an OpenAI model; base URL is optional. The SDK's traces do not follow the base URL: see [OpenAI Agents](frameworks/openai-agents.md#traces). |
| CrewAI | For example `OPENAI_BASE_URL` | For example `OPENAI_API_KEY` | All are optional environment declarations; the model checks its credential when used. |

These are the adapter declarations, not a promise that every model or every gateway implements the same API.[^p4][^pydantic] Use the gateway's documented provider-compatible URL, including any required path prefix. The proof fixtures use an Anthropic Messages endpoint and an OpenAI Chat Completions endpoint. They do not cover OpenAI Responses, arbitrary authentication headers, gateway policy enforcement or billing.

A Future AGI gateway can be the target **when its endpoint and credential contract are compatible with the chosen SDK**. Supplying a URL is URL compatibility, not evidence that a particular gateway service was contacted or accepted the request. No actual Future AGI gateway endpoint is exercised by these fixtures.

## What goes along with a provider's key

An agent that gets a provider's key without the address set for it sends that key to the provider's own host. So whatever hands a key to an agent process hands on, with it, the names below that are set in the same environment. A name that is not set changes nothing.

| Key | Address | Other settings |
| --- | --- | --- |
| `OPENAI_API_KEY` | `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `OPENAI_WEBSOCKET_BASE_URL` | `OPENAI_ORG_ID`, `OPENAI_ORGANIZATION`, `OPENAI_PROJECT_ID`, `OPENAI_PROJECT`, `OPENAI_API_TYPE`, `OPENAI_API_VERSION`, `OPENAI_PROXY`, `OPENAI_CUSTOM_HEADERS`, `OPENAI_AGENTS_DISABLE_TRACING` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` | `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_URL`, `ANTHROPIC_API_BASE` | `ANTHROPIC_PROXY`, `ANTHROPIC_CUSTOM_HEADERS` |
| `GOOGLE_API_KEY`, `GEMINI_API_KEY` | `GOOGLE_GEMINI_BASE_URL`, `GOOGLE_VERTEX_BASE_URL`, `GEMINI_API_BASE` | `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_GENAI_USE_ENTERPRISE`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_GENAI_DEFAULT_HEADERS` |
| `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_AD_TOKEN` | `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_BASE_PATH`, `AZURE_OPENAI_API_INSTANCE_NAME` | `AZURE_OPENAI_API_VERSION`, `OPENAI_API_VERSION`, `OPENAI_API_TYPE`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_API_DEPLOYMENT_NAME` |
| `AZURE_API_KEY` | `AZURE_API_BASE`, `AZURE_ENDPOINT`, `AZURE_OPENAI_ENDPOINT`, `AZURE_RESOURCE_NAME` | `AZURE_API_VERSION` |
| `LANGSMITH_API_KEY`, `LANGCHAIN_API_KEY` | `LANGSMITH_ENDPOINT`, `LANGCHAIN_ENDPOINT`, `LANGCHAIN_BASE_URL`, `LANGSMITH_BASE_URL` | `LANGSMITH_PROJECT`, `LANGCHAIN_PROJECT`, `LANGSMITH_WORKSPACE_ID`, `LANGSMITH_TENANT_ID`, `LANGCHAIN_CUSTOM_HEADERS` |
| `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `TOGETHER_API_KEY`, `FIREWORKS_API_KEY`, `CEREBRAS_API_KEY`, `DASHSCOPE_API_KEY`, `DEEPINFRA_API_KEY`, `SAMBANOVA_API_KEY` | The same name with `_BASE_URL` or `_API_BASE` in place of `_API_KEY` | |
| `XAI_API_KEY` | `XAI_API_BASE` | |
| `CO_API_KEY`, `COHERE_API_KEY` | `CO_API_URL`, `CO_BASE_URL`, `COHERE_API_BASE` | |
| `MOONSHOTAI_API_KEY`, `MOONSHOT_API_KEY` | `MOONSHOTAI_BASE_URL`, `MOONSHOT_API_BASE` | |
| `HEROKU_INFERENCE_KEY`, `HEROKU_API_KEY` | `HEROKU_INFERENCE_URL`, `HEROKU_API_BASE` | |
| `OLLAMA_API_KEY` | `OLLAMA_BASE_URL`, `OLLAMA_HOST`, `OLLAMA_API_BASE` | |

Agents that Omega finds by itself get their keys this way: those of the OpenAI Agents SDK get `OPENAI_API_KEY`, those of the Claude Agent SDK `ANTHROPIC_API_KEY`, and those of a framework that runs models of any provider (LangGraph, Pydantic AI, CrewAI, Google ADK, AutoGen, Strands, Mastra, the Vercel AI SDK) every key of the table that is set. A provider for which the project loads a key itself, for example from a `.env` file, is left out. Another variable that your code reads, such as a search service's key, is not handed on by itself: name it in `env` of `langgraph.json`, in `bridge.env`, or load it in the project.

When an agent's model needs a key that is missing, one line at the start says which one and where to set it. The agent can still be run: a project may load its key only when a run starts.

`HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` reach an agent process by a rule of their own and need no entry.

What goes along comes from the same place as the key. A key from your shell goes with the address from your shell. A project that loads its own key, for example from a `.env` file, gets nothing from your shell beside it: its calls go to the provider's own address, and when another one is set in your shell, one line at the start says so. A project that has an address of its own keeps it, also for a key from your shell; one line at the start then says both, for example `OPENAI_API_KEY from your shell goes to proxy.example.com, the OPENAI_BASE_URL of this project.` This also holds for an address in the `env` of `langgraph.json`, a map or a file such as `.env`: only the project's own processes get it, never Omega's, and its `auth` code does not. A key typed into Studio does not go to such an address: put it beside the address, or set it in the shell where you start Omega. A key saved with `omega login` never goes to a project's agent. On a server with `OMEGA_BRIDGE_ENV_PASSTHROUGH` its operator decides where an agent's calls go: the server's own address stands when that list names it, and without one the server does not start.

Four frameworks have always asked for the address themselves and go on getting it from your shell, whoever has the key: LangGraph and Pydantic AI (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`), Google ADK (`GOOGLE_GEMINI_BASE_URL`) and the Claude Agent SDK (`ANTHROPIC_BASE_URL`).

When an address that is not the provider's own goes along and `bridge.env` does not name it, one line at the start says so, for example `OPENAI_BASE_URL from your shell is used: calls go to gateway.example.com.`

Two lists are exact as they are written: `bridge.env` in `omega.studio.json`, and the operator's `OMEGA_BRIDGE_ENV_PASSTHROUGH` on a server. When one of them names a key and not the address that is set for it:

- **`omega dev`** hands the address on with the key, and says it in that line.
- **`omega serve`**, in a deployment as well, starts the agent with exactly the names of the list, so the key and the prompts go to the provider's own address. Its log says so at the start, before the agent has the key, and `omega doctor`, run in the project with the server's environment, says it before you start the server. To use your address, add it to the list, for example `"env": ["OPENAI_API_KEY", "OPENAI_BASE_URL"]`. If you mean the provider's own address, start `omega serve` with the variable empty (`OPENAI_BASE_URL=`), and the line goes away.

One address is enough: a second one that names the same host is not asked for. Any other setting of the table that such a list leaves out is named in one line on standard error, and the agent starts. `omega deploy` names the ones that are set in your shell and that the deployment does not get.

## Automatic Python activation

For an eligible Python project without an explicit Omega manifest, let the native adapter describe its environment names. Keep the agent's provider URL out of hardcoded SDK options so the selected environment can control routing.[^activation][^fixtures]

For example, the native Claude fixture creates a real `ClaudeSDKClient` from `ClaudeAgentOptions` with a model, `tools=[]` and `setting_sources=[]`, and no `options.env` override, so the SDK reads its base URL from the selected environment. The Pydantic AI fixture builds `Agent("openai-chat:gateway-fixture", defer_model_check=True, retries=0)`: checking the model during a run instead of during discovery lets the initial credential-free discovery probe complete.

`gateway-fixture` is the synthetic fixture's model name, not a production model recommendation. Use a model your gateway supports in your own project. Do not copy the fixture's synthetic credential into a real deployment.[^fixtures]

Provide the URL as a setting and the credential by name. For a Claude Agent SDK project, pass `--env ANTHROPIC_BASE_URL=<your gateway's Messages base URL>` and `--secret ANTHROPIC_API_KEY` to `omega deploy --local-docker --project <dir> --name <name>`, with `ANTHROPIC_API_KEY` available in your shell's secret configuration. For Pydantic AI with an OpenAI Chat Completions model, use `OPENAI_BASE_URL` and `OPENAI_API_KEY` instead.

`--env NAME=value` supplies a plain setting. With `--local-docker`, `--secret NAME` reads that name from the invoking shell and forwards the secret by name rather than putting its value in the Docker argument list. Do not put credentials in a URL, command argument, manifest, build instruction or agent output.[^cli] The deployment's returned access token is a separate credential for calling the served agent; see [Call a deployed agent from code](connect-to-a-deployment.md).

Install your actual SDK through the project's dependency declaration. The fixtures carry `requirements.txt`; the normal deployment dependency-image stage installs those packages. A preloaded SDK in a special proof image would not demonstrate this path.[^dependencies]

<details><summary>Source</summary>

Dependency declarations: `sdks/python/omega_bridge/fixtures/gateway-routing/automatic-p4/requirements.txt:1`, `sdks/python/omega_bridge/fixtures/gateway-routing/automatic-pydantic/requirements.txt:1`. Fixture agent and provenance: `sdks/python/omega_bridge/fixtures/gateway-routing/automatic-pydantic/agent.py:1-8`, `sdks/python/omega_bridge/fixtures/gateway-routing/provenance.json:1-18`.

</details>

### What automatic selection does

The initial child starts with the sanitized OS/control baseline. The loader collects `requiredEnv` and `optionalEnv`, validates names, selects only configured values, registers selected values for masking, waits for the masking acknowledgement, then restarts once. It refuses changed declarations after that restart. Missing or empty required values fail; absent optional values are omitted. The loader includes an explicitly configured empty optional value, but the model SDK may not be able to use it.[^activation]

In a **deployment**, the available values come from the configured `--env`/`--secret` set and the image baseline. In **local development**, the developer's process environment is the configuration. Automatic discovery itself does not read `.env` files or forward the entire parent environment. An agent that requires a credential while importing can fail before it has described its requirements; do not assume the probe will receive undeclared credentials.[^activation-doc]

## An explicitly configured bridge uses `bridge.env`

An explicit `omega.studio.json` keeps precedence over automatic activation. List the **names** that your configured bridge should receive in `bridge.env`; automatic adapter declarations do not add names to that explicit allowlist. List a key's address beside the key: without it `omega serve` lets the key go to the provider's own address ([above](#what-goes-along-with-a-providers-key)).[^activation-doc][^environment]

The configured proof fixture's `bridge.command` runs the packaged Python launcher at its location in the ordinary deployment runtime image, `node /srv/omega/node_modules/@omega/studio-adapter-bridge/dist/runtimes.js`, and its `bridge.env` lists `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL`.[^configured]

That absolute command is specific to the packaged deployment image. For another image or a custom bridge, use the installed command appropriate to that image; see [Deploy an agent written in any language](any-language.md). The environment list contains no values. You still supply the values with deployment settings and secrets.[^configured][^launcher]

## Reserved names and the four protocol controls

Configured `bridge.env` refuses application names beginning with `FI_` or `OMEGA_`, case-insensitively. The trusted Python launcher also removes `PYTHON*` names. Automatic `requiredEnv`/`optionalEnv` validation refuses all three families before forwarding, even when an optional name is not configured. These are distinct checks; do not describe configured bridge validation as itself rejecting every `PYTHON*` name.[^environment][^launcher][^activation]

Four **protocol-owned** variables intentionally remain in the child:

- `OMEGA_BRIDGE_PORT`
- `OMEGA_BRIDGE_TOKEN`
- `OMEGA_BRIDGE_DATA`
- `OMEGA_BRIDGE_PROTOCOL`

They carry the bridge connection and state contract. They are not ambient application credentials, and users should not declare or replace them. Therefore “no ambient `FI_`/`OMEGA_` credentials” does **not** mean “no `OMEGA_` names at all.”[^environment]

This filtering is not a network sandbox or blanket log-redaction guarantee. A model base URL directs the chosen SDK's requests; it does not prove that an agent cannot make other network requests, read its own files or print secrets. Keep the deployment's existing nonroot, loopback publication and network policies; routing does not require privileged mode, host networking or disabling root checks.[^environment][^container]

<details><summary>Source</summary>

Loopback publication and the container's run arguments (no privileged mode or host networking): `packages/agent-server/src/deploy/local-docker.ts:2841-2864`.

</details>

## Traffic to expect at the gateway

With the Claude Agent SDK for Python (observed with `claude-agent-sdk` 0.2.182 and its bundled CLI 2.1.325), one run sends three requests to the configured `ANTHROPIC_BASE_URL`:

- `HEAD /api/hello`, a connectivity probe from the SDK's bundled CLI (user agent `Bun/…`). The gateway does not need to serve it: a refusal does not stop the run.
- Two `POST /v1/messages` requests from the CLI (user agent `claude-cli/…`). Both are model calls and count toward usage, so plan for two model calls per run, not one.

In the same check, the Pydantic AI fixture (an OpenAI-compatible chat model) sends exactly one `POST /v1/chat/completions` per run.

Keep refusing paths the gateway does not serve; the probe is not a reason to open `/api/hello`.

## Check routing rather than just configuration

A useful acceptance check needs all of the following, not just a visible URL setting:

1. Public discovery reports the intended ready entry with no load errors.
2. The child receives the selected base URL and credential, but not unrelated ambient settings; the four internal controls remain present. Record names/booleans, not values.
3. The **real installed SDK** sends a request to the intended endpoint during a public served run.
4. Joining that exact run yields a successful terminal result.
5. Teardown succeeds and successful exact-resource queries confirm absence of the created containers, volumes and images.

The source fixtures under `sdks/python/omega_bridge/fixtures/gateway-routing/` prepare these checks for configured bridge routing, automatic Claude Agent SDK activation and automatic Pydantic AI activation. Their model HTTP services bind only to container loopback and record closed-enum request counters, plus each request's user agent and the query-free path of requests outside the known model routes. They do not record request bodies or credentials. The Messages service reuses the existing text-only, system-role-aware P4 boundary. The SDKs and served deployment transport are not replaced.[^fixtures][^standin]

Those checks remain **pending cloud execution**. The ten focused stand-in tests test the synthetic model boundary, not deployed SDK behavior. Even a successful loopback run would establish only the measured routing/dependency/served path, not a live provider, a real Future AGI gateway service, native-session durability, arbitrary frameworks or production readiness.

<details><summary>Source</summary>

Stand-in and its tests: `sdks/python/omega_bridge/fixtures/claude-agent-sdk-python/model_standin.py:25-90`, `sdks/python/omega_bridge/fixtures/gateway-routing/test_model_standin.py:1-166`.

</details>

[^cli]: `packages/cli/src/deploy-command.ts:59–68,153–164,306–325`.
[^environment]: `packages/studio-adapter-bridge/src/process.ts:67–117`.
[^p4]: `sdks/python/omega_bridge/adapters/claude_agent_sdk.py:33–34`.
[^pydantic]: `sdks/python/omega_bridge/adapters/pydantic_ai.py:21–22`.
[^activation]: `packages/studio/src/boundary/protected-project-loader.ts:325–368`.
[^activation-doc]: [Python discovery and requested environment names](python-discovery.md), especially “Selection and precedence,” “Configuration authority” and “Probe, select, mask, restart.”
[^launcher]: `packages/studio-adapter-bridge/src/runtimes.ts:7–13`.
[^configured]: `sdks/python/omega_bridge/fixtures/gateway-routing/configured-bridge/omega.studio.json:1–8`.
[^dependencies]: `packages/agent-server/src/deploy/stages/python-dependencies.ts:74-112`; `packages/agent-server/src/deploy/local-images.ts:58-92`.
[^container]: `packages/agent-server/src/deploy/dockerfile.ts:85`.
[^fixtures]: `sdks/python/omega_bridge/fixtures/gateway-routing/automatic-p4/agent.py:1–12`.
[^standin]: `sdks/python/omega_bridge/fixtures/gateway-routing/model_standin.py:1–118`.
