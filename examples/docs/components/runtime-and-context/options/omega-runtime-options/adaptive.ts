// The opt-in adaptive helpers. Each one observes the run and, when its signal fires, adds a
// bracketed hint to a later request or records trace events. The status check below fails twice
// before it answers, which is what several of them react to.
import {
  InMemoryTraceSink,
  RuntimeContextManager,
  RuntimeCuriosity,
  RuntimeForaging,
  RuntimePressure,
  RuntimeToolSkill,
  createEmbodiedToolLoop,
  createEmbodimentProfile,
  runAgent,
  tool,
  type RunAgentOptions
} from "@omega/core";

const statusSearch = {
  id: "status-search",
  search: async () => [
    { title: "Status", url: "https://status.example.com", snippet: "All systems normal" }
  ]
};

export const HELPERS = {
  curiosity: () => ({ curiosity: new RuntimeCuriosity({ baseSeed: 7 }) }), // (1)
  pressure: () => ({ pressure: new RuntimePressure() }),
  toolSkill: () => ({ toolSkill: new RuntimeToolSkill() }),
  toolForge: () => ({ toolForge: createEmbodiedToolLoop() }),
  foraging: () => ({ foraging: new RuntimeForaging({ searchPort: statusSearch }) }), // (2)
  embodiment: () => ({ embodiment: createEmbodimentProfile({ enabled: true })! }), // (3)
  contextManager: () => ({
    contextManager: new RuntimeContextManager({
      windowMax: 100_000,
      thresholds: {
        compactAtTokenFraction: 0.8,
        consolidateAtEpisodicPressure: 0.9,
        stuckRepeatCount: 3,
        stallTurns: 4,
        maxFreshStarts: 1
      }
    })
  })
} satisfies Record<string, () => RunAgentOptions>;

export async function main(helper: keyof typeof HELPERS = "curiosity") {
  let calls = 0;
  const fetchStatus = tool({
    name: "fetch_status",
    description: "Fetch the service status.",
    inputSchema: {},
    execute: () => {
      calls += 1;
      if (calls < 3) throw new Error("timeout");
      return { up: true };
    }
  });
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Ops",
      instructions: "Check the status.",
      model: "openai:gpt-4o-mini",
      tools: [fetchStatus]
    },
    "Is the status service up?",
    { ...HELPERS[helper](), trace } // (4)
  );
  return { result, trace };
}

if (process.argv[1] === import.meta.filename) await main();
