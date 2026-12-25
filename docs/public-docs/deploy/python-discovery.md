# Python discovery and requested environment names
<!-- page: type=reference status=ready -->

Python discovery has two separate stages. The Node project loader checks the filesystem for eligible Python candidates; it does not recognize SDK agents, parse Python ASTs, or import project Python code. The Python bridge then finds agents through its framework adapters. A candidate file is not a ready agent: the child must start, answer `describe`, and return a usable entry. An empty catalog yields no entries, and a described load error does not become a runnable entry. A file that does not load is listed with the kind of the error and its place in the project; the agents of the other files stay. The text of the error is never shown, because it can hold what the project read, and neither is a line of its source. The listed step has the command that shows the whole error in your own terminal.

## Selection and precedence

- An explicit `omega.studio.json` manifest takes precedence. Its entries and explicit bridge keep their existing behavior; this automatic environment handshake does not change explicit bridge configuration.
- Native `omega.workflow.json` and `omega.agent.json` fallback declarations take precedence over automatic Python discovery. An explicit `--workflow` module uses a separate selection path.
- A root `langgraph.json` suppresses this automatic Python candidate path rather than replacing its separate configuration path.
- The Node candidate scan skips hidden names, symlinks, excluded dependency/build/test directories, and test-like Python filenames. It skips inaccessible or disappearing descendants for `EACCES`, `EPERM`, and `ENOENT`; root and unexpected scan errors remain explicit.
- The installed bridge runtime is resolved from Omega's own module location, not imported from the project. Finding a candidate does not install that runtime or an SDK.

## Configuration authority

In a deployed container, the configuration is the deployment's `--env` and `--secret` settings plus the image's baseline environment; only declared `requiredEnv` and `optionalEnv` names present there are forwarded.
With local `omega dev` or Studio, the developer's own process environment is the configuration, as with other frameworks' development servers; only the declared names are forwarded from it.

The automatic discovery implementation does not read `.env` files during discovery. Its named lookup uses own properties of the worker's process environment; there is no separate positive configured-name list in the local worker. This does not change explicit manifest environment handling elsewhere in the loader. Deployment configuration must already be present in the container's process environment.

## Probe, select, mask, restart

1. Start the automatic child with the existing sanitized OS baseline and no requested deployment credentials. The bridge retains its existing internal control environment. The child describes environment **names**, not an authority to obtain arbitrary values.
2. Collect and deduplicate `requiredEnv` and `optionalEnv` across entries. An absent `optionalEnv` means an empty list. Validate every declared name, including optional names that are not configured: the existing name grammar is `[A-Za-z_][A-Za-z0-9_]*`; case-insensitive `FI_`, `OMEGA_`, and `PYTHON` prefixes are refused. The combined distinct name set is bounded by the bridge's variable limit.
3. Read only those names using own-property lookup. A missing or empty required value produces a refusal naming the missing variables, without echoing values. An absent optional value is omitted without failure. An optional empty string counts as configured; overlap with a required name still has required-value semantics.
4. Forward the deduplicated required names plus optional names whose configured values exist. With a provider's key it also forwards the address and the settings that are set for that key ([the list](gateway-routing.md#what-goes-along-with-a-providers-key)). Beyond these and the existing OS/control baseline, the hook does not forward unrequested names or copy the whole environment. If nothing is selected, keep the first child: an optional-only catalog with all optional values missing needs no restart.
5. If values are selected, stop the probe and await its exit. Register the selected values in the same `StudioEnvironment` registry and await the existing `beforeImport` masking acknowledgement **before** starting the replacement. Non-credential-shaped values are included, not just recognizable key formats. The registry retains selected values for masking even if the replacement is subsequently refused; OS passthrough is not added as a selected-value registry.
6. Restart the same trusted command exactly once with the selected names. Revalidate both reported name sets and compare each separately against the probe's sets, agent by agent. Changes to either set refuse the replacement and stop it. Reordering or duplicate declarations alone do not constitute a change, and neither does an agent whose file loads only now: when it names something that the process does not have, the project is started again, six times at most.

### A project that needs its key while it loads

`model = ChatOpenAI(...)` at the top of a file needs the key when the file is imported, and the first start has none. The import then stops with an error that names the variable, for example `OPENAI_API_KEY`. The loader starts the project again with that one key, and with the address and the settings that are set for it, when all of this holds:

- The name is the key of a provider in [the list](gateway-routing.md#what-goes-along-with-a-providers-key), or a name that was given to the deployment.
- You have a value for it: in the shell that starts `omega`, in the project's `env`, or in the deployment. On a server with `OMEGA_BRIDGE_ENV_PASSTHROUGH`, the operator lists it.

A project that reads several such keys is started again for each, six times at most. The value is masked before the process has it. A project that loads at the first start is not started again for this.

A file or a graph that still does not load shows the kind of the error with the file and the line, and the one step to take, for example `agent.py line 7 needs OPENAI_API_KEY: set it in the shell where you start omega, and start omega again.` The agents of the other files stay and run. A name that is set in your shell and is no model provider's key, such as a search service's, is not handed on by itself: the entry says how the project gets it, with the line to add to `env` in `langgraph.json`, or from a `.env` file that the project loads.

An agent that names a required variable which nobody gives says so itself, and the others run.

A flag, marker, or generated manifest is not needed to grant automatic discovery access to credentials. This hook does not affect explicit bridge behavior or Python launcher sanitization.

## Dependencies and evidence limits

The Python interpreter, bridge artifacts, and adapter dependencies must already be installed. Installing them is part of the deployment's dependency stage, not an effect of discovery. Python code that needs a credential at import time fails the first, credential-free probe. It is started again only with the key that it asked for ([above](#a-project-that-needs-its-key-while-it-loads)), never with every credential of the environment.

The adapter must declare the optional names it supports, and whether its framework runs models of any provider; the loader does not invent SDK defaults. It adds the providers' keys that such a framework may use, and what belongs to a key that it forwards.

Verified with one Google ADK sample deployed through the CLI with a model stand-in: readiness, a two-turn thread, streaming and cleanup. Other frameworks, live providers, restart persistence and production deployment are not covered by that check.

## Framework entries

Export the framework object from the module named below. The entry ID combines the module path and the public export name. Each framework page gives that adapter's verified scope.

| Framework | Export | Entry ID | Example dependencies |
| --- | --- | --- | --- |
| [Google ADK](frameworks/google-adk.md) | A root `Agent` as `root_agent` in `my_agent/agent.py` | `my_agent.agent.root_agent` | `google-adk==2.14.0` |
| [OpenAI Agents](frameworks/openai-agents.md) | An `agents.Agent` as `agent` in `quickstart.py` | `quickstart.agent` | `openai-agents==0.24.0`, `openai==3.0.0` |
| [Pydantic AI](frameworks/pydantic-ai.md) | A `pydantic_ai.Agent` as `agent` in `production_testing.py` | `production_testing.agent` | `pydantic-ai-slim==2.63.0`, Python 3.11 or later |
| [AutoGen](frameworks/autogen.md) | A native `AssistantAgent` as `agent` in `quickstart.py`; select the export name, not the display name | `quickstart.agent` | `autogen-agentchat==0.7.5`, `autogen-core==0.7.5`, `autogen-ext[openai]==0.7.5` |
| [Strands](frameworks/strands.md) | `agent` in `quickstart/agent.py`, with demonstration calls under `if __name__ == "__main__":` | `quickstart.agent.agent` | `strands-agents==1.65.0`, Python 3.10 or later |
| [Claude Agent SDK](frameworks/claude-agent-sdk.md) | A `ClaudeSDKClient` as `client` in `agent.py` | `agent.client` | `claude-agent-sdk==0.2.182` |
| [LangGraph Python](frameworks/langgraph.md) | The compiled graph as `agent` in `quickstart.py`; the compiled graph must have `checkpointer is None`, and the builder alone is not an entry | `quickstart.agent` | `langgraph==1.2.22`, `langchain==1.5.0`, `langchain-core==1.8.0`, `langgraph-checkpoint==4.3.1`, `langgraph-checkpoint-sqlite==3.1.3` |

## Node projects

When a project has no manifest, no `omega init` files and no eligible Python candidate, the loader checks for Node candidates: `.js`, `.mjs`, `.ts` and `.mts` files, skipping declaration, test and spec files, hidden names, symlinks, and dependency, build and test directories. A root `langgraph.json` suppresses this path too, and Python candidates take precedence in a project that has both. As with Python, a candidate becomes a ready agent only when the Node runtime child describes it. Declared environment names follow the same rules, and names starting with `NODE_` are also refused.

Verified with one Mastra project deployed to local Docker from an Omega checkout, with a model stand-in: readiness and a second turn using caller-supplied history. Standalone CLI images, unmodified official quickstart projects, TypeScript builds of your project, live providers and native persistence are not covered by that check.
