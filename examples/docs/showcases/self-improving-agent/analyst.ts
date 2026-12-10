// The latency analyst and the two agents that work for it: a tool writer the tool forge asks for
// code, and a confidence judge the context manager consults when the analyst looks stuck. The
// organs around the analyst's loop, its approval policy and its completion check are built here.
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  RuntimeContextManager,
  RuntimeCuriosity,
  RuntimePressure,
  createContextRotDetector,
  createMetacognitionFromProvider,
  createOmega,
  type AdversarialVerifier,
  type AgentSpec,
  type MemoryStore,
  type ModelProvider,
  type RuntimeToolForge,
  type RuntimeToolSkill,
  type ToolApprovalHandler,
  type TraceSink
} from "@omega/core";
import { measuredP95, metricsApi } from "./world.ts";

export function analystSpec(model: string): AgentSpec {
  return {
    id: "latency-analyst",
    name: "Latency analyst",
    instructions:
      "Answer latency questions with numbers you computed. Get samples with fetch_latency, " +
      "then compute. If no tool computes what you need, call forge_tool.",
    model,
    tools: ["fetch_latency"]
  };
}

export const toolWriter = (model: string): AgentSpec => ({
  id: "tool-writer",
  name: "Tool writer",
  instructions: "Write small, tested, read-only tools.",
  model
});

export const confidenceJudge = (model: string): AgentSpec => ({
  id: "confidence-judge",
  name: "Confidence judge",
  instructions: "Judge whether the agent is making progress toward its goal.",
  model
});

/** Who may add code to the analyst's toolbox, and run it: read-only analysis tools only. */
export const forgePolicy: ToolApprovalHandler = (request) => {
  const reviewerId = "platform-team";
  // A forged tool asks before every call too: its request names the tool instead of a capability.
  const asked = request.annotations?.metadata?.["forged"] === true ? request.toolName : String(request.arguments.capability ?? "");
  return /latency|percentile|p\d\d/.test(asked)
    ? { approved: true, reviewerId }
    : { approved: false, reason: "Only read-only analysis tools may be forged.", reviewerId };
};

/** The completion check: it recomputes the p95 from the samples and reads only the answer. */
export const latencyCheck: AdversarialVerifier = { kind: "executed", // a computed check: an answer it still refutes fails the run
  verify: async ({ task, claimedSolution }) => {
    const service = /of (\w+)/.exec(task)?.[1] ?? "";
    const claimed = Number(/(\d+) ms/.exec(claimedSolution)?.[1]);
    const ok = claimed === measuredP95(service);
    return ok
      ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }
      : {
          protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
          verdict: "likely_wrong",
          accept: false,
          refutation: `${claimed} ms is not the p95 of ${service}'s samples.`
        };
  }
};

export interface AnalystAppOptions {
  readonly provider: ModelProvider;
  readonly spec: AgentSpec;
  readonly forge: RuntimeToolForge;
  readonly toolSkill: RuntimeToolSkill;
  readonly memory: MemoryStore;
  readonly trace: TraceSink;
}

/** One app per question: fresh organ counters, and the shared forge, tool skill and memory. */
export function analystApp({ provider, spec, forge, toolSkill, memory, trace }: AnalystAppOptions) {
  const runbook = async () => {
    const notes = await memory.list("workspace");
    return notes.filter((note) => note.tags?.includes("runbook")).map((note) => note.content);
  };
  return createOmega({
    providers: [provider],
    agents: [spec],
    tools: [metricsApi().fetchLatency],
    trace,
    maxTurns: 12,
    contextManager: new RuntimeContextManager({ // (1)
      windowMax: 100_000,
      thresholds: {
        compactAtTokenFraction: 0.8,
        consolidateAtEpisodicPressure: 1_000_000,
        stuckRepeatCount: 4,
        stallTurns: 8,
        maxFreshStarts: 1,
        lowConfidence: 0.3
      },
      recall: runbook,
      metacognition: createMetacognitionFromProvider(provider, confidenceJudge(provider.id))
    }),
    curiosity: new RuntimeCuriosity({ baseSeed: 7 }), // (2)
    pressure: new RuntimePressure(),
    toolSkill, // (3)
    toolForgeEngine: forge, // (4)
    approvalRequired: (tool) => (tool?.name === "forge_tool" ? "New code needs review" : undefined),
    approveTool: forgePolicy,
    rotDetector: createContextRotDetector(), // (5)
    adversarialVerify: { verifier: latencyCheck, maxRetries: 2 } // (6)
  });
}
