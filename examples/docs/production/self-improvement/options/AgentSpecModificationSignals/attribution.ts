// AgentSpecModificationSignals: `attribution`, which grounds every proposed change in the top cause
// that attributeRun ranked for a bad answer, and `metadata`, which the proposal does not read.
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  attributeRun,
  extractMemoryReadsFromTrace,
  proposeAgentSpecModification,
  runAgent,
  type AgentSpec
} from "@omega/core";

const spec: AgentSpec = {
  id: "profile-desk",
  name: "Profile desk",
  instructions: "Answer briefly.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["session"], writeUserMessages: true }
};
const guard = "Confirm the customer's city before you use a remembered one.";

export async function main() {
  const trace = new InMemoryTraceSink();
  const memory = new InMemoryMemoryStore();
  const sessionId = "profile-1";
  await runAgent(spec, { input: "My home city is Lisbon.", sessionId }, { trace, memory });
  const question = { input: "Which city do I live in now?", sessionId };
  const bad = await runAgent(spec, question, { trace, memory });
  const attribution = attributeRun({ // (1)
    output: bad,
    memoryReads: extractMemoryReadsFromTrace(await trace.list(bad.traceId)),
    attributedAt: "2026-09-25T06:00:00.000Z"
  });
  const proposal = proposeAgentSpecModification(
    spec,
    {
      errorClasses: { "stale-profile": 2 },
      attribution, // (2)
      metadata: { window: "2026-09-24" } // (3)
    },
    { errorClassThreshold: 2, instructionGuards: { "stale-profile": guard } }
  );
  const [change] = proposal.changes;
  const [top] = attribution.candidates;
  const ref = change?.attributionRef;
  if (top === undefined || ref === undefined) throw new Error("nothing was attributed");
  const lines = [
    `answer: ${bad.content}`,
    `top cause: ${top.kind}, ${attribution.candidates.length} candidate(s)`,
    `${change?.kind} grounded in it: ${ref.causeArtifactId === top.artifactId}`,
    `attribution fingerprint on the change: ${ref.fingerprint === attribution.fingerprint}`
  ];
  for (const line of lines) console.log(line);
  return { attribution, proposal, lines };
}

if (process.argv[1] === import.meta.filename) await main();
