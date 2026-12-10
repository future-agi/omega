// How-to "Stop a stuck loop": three loop guards watch one agent's tool results. The anti-thrash
// guard notices failures that repeat without new information, the repetition tracker notices the
// same call returning the same result, and the exploration controller decides when an approach has
// stopped making progress. One hook turns their decisions into a message the model reads, and stops
// the run if the model keeps looping after it was told.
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

/** A build whose tests fail until a dependency is pinned back. */
export function buildTools() {
  let pinned = false;
  const runTests = tool({
    name: "run_tests",
    description: "Run the test suite.",
    inputSchema: {},
    annotations: { readOnly: true },
    execute: () => pinned
      ? { passed: 10, failed: 0 }
      : { passed: 8, failed: 2, firstFailure: "rates.test.ts:12 fetchRates is not a function" }
  });
  const readLog = tool({
    name: "read_log",
    description: "Read the last install log.",
    inputSchema: {},
    annotations: { readOnly: true },
    execute: () => ({ log: "rates-client upgraded 2.9.1 -> 3.0.0 (3.0.0 removed fetchRates)" })
  });
  const pinDependency = tool({
    name: "pin_dependency",
    description: "Pin a dependency to one version.",
    inputSchema: { name: "string", version: "string" },
    execute: ({ name, version }: { name: string; version: string }) => {
      pinned = name === "rates-client" && version === "2.9.1";
      return { pinned: `${name}@${version}` };
    }
  });
  return { runTests, readLog, pinDependency };
}

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const log: string[] = [];
  const thrash = createAntiThrashGuard({ enabled: true, repeatsBeforeEscalate: 3 }); // (1)
  const repetition = createToolRepetitionTracker();
  const exploration = new ExplorationController({ deadRouteThreshold: 3 });
  let warnings = 0;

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
  log.push(`answer          ${String(result.content)}`);
  for (const line of log) console.log(line);
  return { result, log };
}

if (process.argv[1] === import.meta.filename) await main();
