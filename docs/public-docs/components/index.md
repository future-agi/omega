# Core components
<!-- page: type=landing status=ready -->

The parts every Omega agent is built from. Each page explains one component with a tested example, and its options page lists every field. Start with [Agents](agents.md).

<!-- cards cols=2 -->
- [Agents](agents.md): Instructions, a model and tools, run as one loop.
- [Models and providers](models-and-providers.md): Any vendor or local model behind one string.
- [Choose a model for subagents](subagent-model.md): Give agent tools a fixed model, an allowed list, or the parent's model.
- [Tools](tools.md): Typed functions the model calls. See [provider wire names](tools-options.md#provider-wire-names-and-collisions) for tool name collisions and tool alias history replay.
- [Approvals and human-in-the-loop](approvals-and-hitl.md): A person approves risky calls.
- [Sandbox](sandbox.md): Where file and shell tools may read, write and run.
- [Streaming](streaming.md): Text and events as the run produces them.
- [Short-term memory](short-term-memory.md): What an agent keeps between turns.
- [Organs](organs.md): Built-in recovery, off unless you turn it on.
- [Tool forge and tool memory](tool-forge.md): An agent writes a missing tool and keeps it.
- [Verification](verification.md): Accept an answer only when a check passes.
<!-- /cards -->

Memory, orchestration and the terminal agent have sections of their own: [Memory](../memory/index.md), [Orchestration](../orchestration/index.md) and [the terminal agent](../chat/index.md).
