// Every organ that adds a hint, on one run at once. The agent polls a rollout: the status call
// times out twice, then reports "pending" four times, then "live". Each organ reacts in its own
// way, and all of their hints reach the same requests.
import {
  InMemoryTraceSink,
  RuntimeContextManager,
  RuntimeCuriosity,
  RuntimeForaging,
  RuntimePressure,
  RuntimeToolSkill,
  createContextRotDetector,
  createEmbodiedToolLoop,
  createEmbodimentProfile,
  runAgent,
  tool,
  type RunAgentOptions
} from "@omega/core";

export function organs(): RunAgentOptions { // (1)
  return {
    curiosity: new RuntimeCuriosity({ baseSeed: 7 }),
    pressure: new RuntimePressure(),
    toolSkill: new RuntimeToolSkill(),
    toolForge: createEmbodiedToolLoop(),
    foraging: new RuntimeForaging({
      searchPort: {
        id: "status-pages",
        search: async () => [
          { title: "Status API", url: "https://status.example.com/api", snippet: "Use region=eu" }
        ]
      },
      maxForagesPerRun: 1
    }),
    embodiment: createEmbodimentProfile({
      enabled: true,
      curiosity: { stallWindowTurns: 3, noProgressThreshold: 0.1 } // (2)
    })!,
    contextManager: new RuntimeContextManager({
      windowMax: 100_000,
      thresholds: {
        compactAtTokenFraction: 0.8,
        consolidateAtEpisodicPressure: 1_000_000,
        stuckRepeatCount: 10, // (3)
        stallTurns: 10,
        maxFreshStarts: 1
      }
    }),
    rotDetector: createContextRotDetector()
  };
}

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  let calls = 0;
  const rolloutStatus = tool({
    name: "rollout_status",
    description: "Read the state of a rollout.",
    inputSchema: { rollout: "string" },
    annotations: { readOnly: true },
    execute: () => {
      calls += 1;
      if (calls <= 2) throw new Error("timeout after 10s");
      return { rollout: "checkout-42", state: calls <= 6 ? "pending" : "live" };
    }
  });
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Ops",
      instructions: "Report when the rollout is live.",
      model,
      tools: [rolloutStatus]
    },
    "Is rollout checkout-42 live yet?",
    { ...organs(), trace }
  );
  return { result, trace };
}

if (process.argv[1] === import.meta.filename) await main();
