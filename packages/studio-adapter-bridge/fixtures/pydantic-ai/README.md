# Pydantic AI sample behind omega-bridge/1 (ANY-HARNESS-r2 P1, slice 1)

The acceptance sample for "your own process": a Pydantic AI agent (Python) behind a small standard-library server
that speaks `omega-bridge/1`. It is deployed unchanged with `omega deploy --local-docker` by the conformance suite
(`../../conformance/run.mjs`), which checks C1-C8 on the replay tier.

## Source and revision

- `agent.py`: written for this fixture in the form Pydantic AI's own docs give an agent (`Agent(model, instructions=...)`).
  It imports nothing of Omega. `defer_model_check=True` means no provider client is made at import, so the agent
  loads without a model key.
- `server.py`: written for this fixture. Standard library only, plus the Pydantic AI message classes it maps the
  replay tier's `history` onto. Its first lines insert its own directory on `sys.path`, because `python -I` leaves it off.
- Pydantic AI: `pydantic-ai-slim[anthropic]==2.63.0` (PyPI, released 2026-10-28; `requires_python >=3.11`). Debian
  bookworm's `python3` (the runtime image's base, `node:22-bookworm-slim`) is 3.11.
- Checked against the Pydantic AI docs (pydantic.dev/docs/ai, read 2026-11-13; the pages name no version):
  `FunctionModel` and `AgentInfo` from `pydantic_ai.models.function`; a function model takes
  `(list[ModelMessage], AgentInfo)` and returns a `ModelResponse` (a synchronous one runs in a worker thread);
  `Agent(..., defer_model_check=True)`; `agent.run(user_prompt, message_history=..., model=...)`; `result.output`.
  `ModelRequest`, `ModelResponse`, `UserPromptPart` and `TextPart` from `pydantic_ai.messages` are named in the
  docs' printed history, not in a construction example: their constructors as used here are **unverified at 2.63.0**
  until the first run.

## How it is installed and started

`omega.studio.json`:

- `build.systemPackages`: `python3`, `python3-venv`;
- one `build.dockerfileLines` RUN line makes `/opt/sample` and installs the pinned Pydantic AI into it;
- `bridge.command`: `/opt/sample/bin/python -I -B server.py agent` (no shell; the working directory is the bundle);
- `bridge.env`: `ANTHROPIC_API_KEY`, by name. Without it (no `--secret ANTHROPIC_API_KEY`), `server.py` answers with
  Pydantic AI's own test model (`FunctionModel`): `turn <n>; first: <the thread's first message>`, so C2 and C7 can
  see turn 1 from turn 2 and turn 3. A message containing `slowly` makes that model wait 8 s (C4, C5).

## The two-agent variant (local C8)

`../pydantic-ai-two-agents/` is laid over this directory by the suite before revision 3: it adds `billing_agent.py`,
whose import fails (`import missing_billing_sdk`), and an `omega.studio.json` whose command names both agents.
`describe` then lists `billing_agent` with its load error; the deploy fails, names it and its error in one line, removes
revision 3 and starts revision 2 again.

## Digests ("unchanged" is checked against these)

sha256 of each file as committed:

| File | sha256 |
|---|---|
| `pydantic-ai/agent.py` | `dfa8b967ecb040d596695b856b2d653dd3e71e0e43b1402b4f4d861521cbb665` |
| `pydantic-ai/server.py` | `897d81d9ff78cdf9f2bf52b7a085944f95b7b345bac96ef60a829587be98828a` |
| `pydantic-ai/omega.studio.json` | `699749240d3e4c73d8e7e075563e839336c214549666fb5f700db6253bbbbb56` |
| `pydantic-ai-two-agents/billing_agent.py` | `a6142bb09383d275c3ce8a255ee527f9b6ee37506e4ef5610abbc7fc5bdb9a16` |
| `pydantic-ai-two-agents/omega.studio.json` | `86d295bee6202646eb18672fb01de0faaf1679baed8fc52a393a9ad4d10f99ba` |

The suite also records each file's digest before revision 1 and after revision 2 (outside `.omega/`), and fails when
anything changed or appeared.
