// runForgeLoop, the loop under RuntimeToolForge: you supply every part. Here a second version of a
// tool is forged as the child of the first in the skill library, and a body that hard-codes the
// task's own values is refused before any test runs.
import type { MemoryEmbedder } from "@omega/memory";
import {
  NoopSandbox,
  compileForgedToolDefinition,
  createReversibleToolRegistry,
  createSkillLibrary,
  defineSkillArtifact,
  makeForgedToolRecord,
  makeTestExecutingValidator,
  runCreatorLint,
  runForgeLoop,
  type ForgeLoopOptions,
  type IterativeCodegenPort,
  type ProvenToolFactory
} from "@omega/core";

const P95 = (rank: string) => "function p95(input) { const s = [...input.samples].sort((a, b) => " +
  `a - b); return { p95: s[Math.${rank}(0.95 * s.length) - 1] ?? null }; }`;
const embedder: MemoryEmbedder = { embed: (text) => [text.includes("p95") ? 1 : 0.1, 0.5] };

export const seen: string[][] = [];
const writerFor = (code: string): IterativeCodegenPort => ({
  generate: (_gap, peers) => {
    seen.push(peers.map((peer) => peer.libraryKey)); // (1)
    return {
      code,
      description: "p95 of latency samples",
      tests: [{ name: "1..20", input: { samples: Array.from({ length: 20 }, (_, i) => i + 1) },
        assertion: "equals", expected: { p95: 19 } }],
      inputSchema: { samples: { type: "array", items: { type: "number" } } }
    };
  }
});
const toolFactory: ProvenToolFactory = (proposal) => compileForgedToolDefinition(
  makeForgedToolRecord({
    name: proposal.proposedName,
    description: proposal.proposedDescription,
    code: String(proposal.metadata?.code),
    inputSchemaProperties: { samples: { type: "array" } }
  }))!; // (2)

export async function main() {
  let id = 0;
  const library = createSkillLibrary(embedder);
  const options: ForgeLoopOptions = {
    registry: createReversibleToolRegistry(),
    sandbox: new NoopSandbox(),
    sandboxValidator: makeTestExecutingValidator(), // (3)
    toolFactory,
    artifact: defineSkillArtifact({ name: "latency", version: "1.0.0", description: "Latency.",
      tools: [] }, { allowedTools: ["p95"] }),
    skillLibrary: library,
    codegenPort: writerFor(P95("ceil")),
    diagnosePort: (attempt) => ({ kind: "fix-tool", explanation: "retry",
      patchedCode: attempt.code }),
    config: { maxRounds: 2, retrievalTopK: 3, requireSignedArtifact: false, // (4)
      injectedClock: () => 0, injectedId: () => `v${(id += 1)}` }
  };
  const gap = { capability: "p95", reason: "No percentile tool." };
  const first = await runForgeLoop(gap, options);
  first.rollback?.(); // (5)
  const second = await runForgeLoop(gap, { ...options, lineageParentKey: first.libraryKey! }); // (6)
  const lineage = library.lineageOf(second.libraryKey!).map((entry) => entry.libraryKey);

  const hardCoded = writerFor('function p95(input) { return input.service === "checkout-api" ' +
    "? { p95: 400 } : null; }");
  const withContext = { ...gap, taskContext: { service: "checkout-api" } }; // (7)
  const refused = await runForgeLoop(withContext, { ...options, codegenPort: hardCoded });
  const lint = runCreatorLint(await hardCoded.generate(withContext, [], []), withContext);

  const lines = [
    `first: applied=${first.applied} key=${first.libraryKey}`,
    `second: applied=${second.applied} key=${second.libraryKey} ` +
      `lineage (root first)=${lineage.join(", ")}`,
    `peers the writer saw: ${JSON.stringify(seen.slice(0, 2))}`,
    `hard-coded body: applied=${refused.applied} abandoned=${refused.abandonedReason} ` +
      `rounds=${refused.rounds.length}`,
    `  ${lint.reason?.split(" — ")[0]}`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
