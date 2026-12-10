// Learning from a week of traces: the trend of failures that repeated across runs, the signals the
// spec-change rules read, and one proposal for each kind of change the team allows. Nothing here
// changes the agent; the held-out suite and the promotion rules decide that.
import {
  createOmega,
  deriveAgentSpecModificationSignalsFromTrace,
  proposeAgentSpecModification,
  type AgentSpec,
  type AgentSpecModificationCriteria,
  type InMemoryTraceSink,
  type ModelProvider,
  type TraceEvent
} from "@omega/core";

/** Your classifier: which recorded events count as which kind of mistake. */
export function errorClassesOf(events: readonly TraceEvent[]) {
  const classes: Record<string, number> = {};
  const count = (name: string) => (classes[name] = (classes[name] ?? 0) + 1);
  for (const event of events) {
    const failed = event.kind === "tool.finished" && event.data.ok === false;
    if (failed && event.data.name === "fetch_latency") count("metrics-timeout");
    if (event.kind === "model.adversarial_verify.refuted") count("unmeasured-percentile");
  }
  return classes;
}

/** The kinds of change the team allows the loop to propose. You write the sentences. */
export const CANDIDATES: Readonly<Record<string, AgentSpecModificationCriteria>> = {
  "add two rules": {
    errorClassThreshold: 2,
    instructionGuards: {
      "metrics-timeout": "Call fetch_latency with window 5m; the 1h window times out.",
      "unmeasured-percentile":
        "Compute every percentile with a tool; never read it off the samples."
    }
  },
  "fail fast": { failFastThreshold: 2 }
};

export async function learnFromWeek(input: {
  readonly provider: ModelProvider;
  readonly spec: AgentSpec;
  readonly trace: InMemoryTraceSink;
  readonly traceIds: readonly string[];
  readonly at: string;
}) {
  const { provider, spec, trace, traceIds, at } = input;
  const app = createOmega({ providers: [provider], agents: [spec], trace });
  const trend = await app.learnFromTraceTrend({ traceIds }, { generatedAt: at }); // (1)
  const signals = {
    ...deriveAgentSpecModificationSignalsFromTrace(trace.events), // (2)
    errorClasses: errorClassesOf(trace.events)
  };
  const proposals = Object.entries(CANDIDATES).map(([name, criteria]) => ({
    name,
    proposal: proposeAgentSpecModification(spec, signals, criteria, { proposedAt: at }) // (3)
  }));
  return { trend, signals, proposals };
}
