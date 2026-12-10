# Stop a stuck loop
<!-- page: type=how-to status=ready backed-by=examples/docs/gaps/gap-verify/stuck-loop.ts -->

Notice when an agent keeps repeating a failing tool call, tell it to change approach, and end the run if it keeps looping after the warning.

## When to use

- **An agent repeats a failing tool call** with the same arguments ([steps](#steps)).
- **Long unattended runs** that must end instead of burning turns ([Run the agent with the hook](#run-the-agent-with-the-hook)).
- **You want the model warned before it is stopped** ([Read every tool result](#read-every-tool-result)).

<details><summary>Source</summary>

The keyless test runs the guards on a scripted model that loops. The "A real model" command has a key-gated live test: `OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... node --import tsx --test examples/docs/how-to/agents/ha/stop-a-stuck-loop.live.test.ts`. It has not been run: no OpenAI key was available.

</details>

## When not to use

- **A simple count is enough.** Cap turns or calls ([Limit turns and tool calls](limit-turns-and-tool-calls.md)).
- **The tool fails for a reason the model cannot fix.** Handle the error in the tool ([Handle a failing tool](../tools/handle-a-failing-tool.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Verification](../../components/verification.md) for what each guard decides, and [Events and hooks](../../components/events-and-hooks.md) for `onToolResult`.
- No key for the check below. A live run needs any vendor's key.

<details><summary>Imports</summary>

<!-- include: examples/docs/gaps/gap-verify/stuck-loop.ts#L6-L16 -->
```ts
import {
  ExplorationController,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createAntiThrashGuard,
  createProviderFromModel,
  createToolRepetitionTracker,
  tool,
  type RuntimeToolResultHandler
} from "@omega/core";
```

</details>

## Steps

<!-- steps -->
### Create the three guards

One per run. None of them calls a model.

<!-- include: examples/docs/gaps/gap-verify/stuck-loop.ts#L50-L54 -->
```ts
  const log: string[] = [];
  const thrash = createAntiThrashGuard({ enabled: true, repeatsBeforeEscalate: 3 }); // (1)
  const repetition = createToolRepetitionTracker();
  const exploration = new ExplorationController({ deadRouteThreshold: 3 });
  let warnings = 0;
```

<!-- annotations -->
1. Off unless `enabled`. It escalates on the third near-identical failure in a row, and does not say stop.

### Read every tool result

The repetition tracker sees every result; the anti-thrash guard sees each failing test run; the exploration controller scores each test run by how many tests still fail. The first warning is a message; a second one ends the run.

<!-- include: examples/docs/gaps/gap-verify/stuck-loop.ts#L56-L81 -->
```ts
  const onToolResult: RuntimeToolResultHandler = (result, { call }) => {
    const said: string[] = [];
    const notices = repetition.record({ call, result }).notices; // (1)
    said.push(...notices.map((notice) => `repetition ${notice.kind}`));
    const outcome = result.content as { failed?: number; firstFailure?: string };
    if (call.name === "run_tests") {
      const failing = outcome.failed ?? 0;
      const assessment = failing > 0 ? thrash.record(outcome.firstFailure ?? "") : undefined; // (2)
      if (failing === 0) thrash.reset();
      const approach = `run_tests:${JSON.stringify(call.arguments)}`;
      exploration.observe({ approachId: approach, proven: !failing, errorDistance: failing / 10 });
      const decision = exploration.decide(approach); // (3)
      said.unshift(`${failing} failing`, `anti-thrash ${assessment?.recommendation ?? "reset"}`,
        `exploration ${decision.kind}`);
    }
    log.push(`${call.name.padEnd(15)} ${said.join(" | ")}`.trimEnd());
    const stuck = said.some((item) => /escalate|explore|same_call/.test(item));
    if (!stuck) return;
    warnings += 1;
    const content = "[loop guard] This call keeps failing the same way. Do not repeat it. Change " +
      "approach: read the log, or change what the tests depend on. " +
      notices.map((notice) => notice.modelInstruction).join(" ");
    if (warnings === 1) return { role: "user", content }; // (4)
    log.push("guard           stopped the run: the model kept looping after a warning");
    return { action: "finalize", messages: { role: "user", content } }; // (5)
  };
```

<!-- annotations -->
1. Notices such as `same_call_stagnation`: the same call returned the same result a third time.
2. `escalate` after three failures whose text matches once paths and numbers are removed.
3. `explore` after three test runs with no progress; `abandon` when the error grows.
4. The first warning: a message the model reads before its next turn.
5. After a second warning, the next request allows no tool calls and asks for the answer.

### Run the agent with the hook

<!-- include: examples/docs/gaps/gap-verify/stuck-loop.ts#L83-L97 -->
```ts
  const provider = createProviderFromModel(model);
  const { runTests, readLog, pinDependency } = buildTools();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true })
      .register(runTests).register(readLog).register(pinDependency)
  });
  const fixer = {
    id: "build-fixer",
    name: "Build fixer",
    instructions: "Make the test suite pass. Report what you changed.",
    model: provider.id,
    tools: ["run_tests", "read_log", "pin_dependency"]
  };
  const result = await runtime.run(fixer, { input: "CI is red. Fix it." }, { onToolResult });
```
<!-- /steps -->

## Check that it works

<!-- verified-by: examples/docs/gaps/gap-verify/stuck-loop.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-verify/stuck-loop-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-verify/stuck-loop-output.ts -->
```text
run_tests       2 failing | anti-thrash continue | exploration refine
run_tests       2 failing | anti-thrash continue | exploration refine
run_tests       2 failing | anti-thrash escalate | exploration explore | repetition same_call_stagnation
read_log
pin_dependency
run_tests       0 failing | anti-thrash reset | exploration refine
answer          Pinned rates-client to 2.9.1: 3.0.0 removed fetchRates. All 10 tests pass.
```

The third identical failure tripped all three guards at once. The model read the warning, read the install log, pinned the dependency, and the tests passed. The test also runs a model that ignores the warning: at its next identical failure the hook ends the run, and the last request allows no tool call.

## Variations

<!-- tabs -->
<!-- tab: No API key -->
The command above: a scripted model plays the build fixer, and the tools, the three guards and the hook are real.

<!-- tab: A real model -->
> [!CAUTION]
> This calls a real model and bills your vendor account.

<!-- verified-by: examples/docs/how-to/agents/ha/stop-a-stuck-loop.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
OMEGA_LIVE_MODEL=openai:gpt-4o-mini OPENAI_API_KEY=... \
  node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/gaps/gap-verify/stuck-loop.ts
```

A real model may read the log before it repeats a call three times; then no guard fires.
<!-- /tabs -->

Tune each guard with its options: `similarityThreshold` and `repeatsBeforeEscalate` for anti-thrash, `deadRouteThreshold` and `plateauEps` for exploration ([Verification options](../../components/verification-options.md)). `RouteController` is the simpler alternative to exploration control: it counts failures of the same approach and names a technique to switch to.

## If something goes wrong

- [OmegaFinalResponseRequiredError](../../help/troubleshooting/running-agents.md#omegafinalresponserequirederror-the-model-called-a-tool-during-the-required-final-response-turn-3): the model still called a tool on the turn the hook made final.
- [Agent contract blocked: No tool is registered](../../help/troubleshooting/running-agents.md#agent-contract-blocked-tools0-no-tool-is-registered-for-search_docs): register each tool the agent's `tools` names.

## Related

<!-- cards -->
- [Verification](../../components/verification.md): what each loop guard decides.
- [Verification options](../../components/verification-options.md): every setting of the three guards.
- [Verify before you answer](verify-before-you-answer.md): the evidence ledger on the same hook.
- [Organs](../../components/organs.md): built-in organs that add hints when an agent repeats itself.
<!-- /cards -->
