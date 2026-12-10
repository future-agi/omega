# Pydantic AI native adapter fixture

`project/production_testing.py` is the unchanged fenced example in Pydantic AI
v2.63.0's production documentation. `provenance.json` binds the source, extracted
bytes and MIT license. The upstream document and license are retained in
`upstream/`; neither directory is an executable project. The project contains
only the official Python file, with no Omega manifest, wrapper or driver.

This is version-pinned **unrendered documentation code**. Its model template
is not a configured live provider.
`defer_model_check=True` makes import safe; the official `test_support_agent`
function runs only when explicitly called. The cloud tests disable model
requests and use the real `pydantic-ai-slim==2.63.0` SDK on Python 3.11 or newer.
No provider key or external inference is used.

## Model-only binding

`child_driver.py` is outside the project root. It installs an import hook for
`production_testing` and then runs the trusted packaged bootstrap with no
positional target. The real registry selects and imports the project. The hook
executes the original module, checks native `Agent` identity and zero model
calls, and assigns only `agent.model = FunctionModel(...)` using the public
setter. It does not replace the agent, registry, adapter dispatch or runtime,
and does not rely on a context-variable override crossing HTTP threads.

The model returns the prompts it actually receives. Tests verify a single final
frame, save bytes from `all_messages_json`, native tool call/result restoration,
validated structured output, restart on the same data directory, thread
isolation, and unchanged project hashes before and after child execution.

## Running on a cloud machine

Build the bridge dependency closure with
`pnpm --filter '@omega/studio-adapter-bridge...' build`. Install `requirements.txt`
in a dedicated Python virtual environment. Set `PYDANTIC_PROOF_ROOT` to the
repository's absolute path, then run that environment's Python with
`-I -B -m pytest -v -o addopts= -o junit_family=legacy` and the absolute path to
`test_adapter.py`. Use `--junitxml` for native per-case evidence.

Expected BASE assertions: all 19 non-control cases in `test_adapter.py` fail on
adapter availability or absent native discovery. The three `test_control_*`
cases pass on both arms and are not RED evidence. No missing adapter import
occurs during collection.

## Capability boundary

The adapter is final-only (`streams: []`), with `interrupts: false` and caller-
mediated `state: save`. The caller returns the exact JSON-string `final.save`
as `previous`; the SDK validates that native history on the next run. The
adapter does not replay the bridge's user/assistant history and writes no second
store. Restart without `previous`, even with the same data directory, does not
restore a conversation. Callers must bind saves to the correct thread and
protect them as conversation data; the JSON blob is not an authorization token.

The child tests cover C1/C2 at the packaged Python bridge boundary, not ordinary
CLI/Studio activation, container deployment, live-provider quality or redeploy
persistence. C3 is not run: there are no message frames or incremental streaming.
C4–C8 are not certified. The Python runtime accepts cooperative cancellation
(`202 requested`), with `404 run_not_active` for inactive IDs and
`409 run_finishing` at the finish race. Thread DELETE returns `200 forgotten`
after any adapter hook and addressed thread-scope cleanup; busy threads return
`409 thread_busy`, adapter load errors `503 adapter_unavailable`, unsafe paths
`409 unsafe_thread_path`, and cleanup failures `500 thread_forget_failed`.
These controls do not certify provider cancellation. Scoped cleanup does not
retrieve or erase caller-retained history/save data or native state outside
those scopes; the caller-mediated `final.save`/`previous` contract is unchanged.
`requiredEnv: []` means no universally inferable environment requirement; the
project remains responsible for configuring its selected provider.

<details>
<summary>Source</summary>

- Cooperative task cancellation and responses: `sdks/python/omega_bridge/bootstrap.py:53-58`, `sdks/python/omega_bridge/bootstrap.py:162-176`.
- Thread forget and scoped cleanup: `sdks/python/omega_bridge/bootstrap.py:141-144`, `sdks/python/omega_bridge/bootstrap.py:213-237`, `sdks/python/omega_bridge/registry.py:587-599`.

</details>
