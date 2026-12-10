// ExtendToolsetForGapOptions: which gate blocks when, what reaches the receipt, and a local
// unsigned artifact that is allowed only when you say so.
import {
  NoopSandbox,
  createReversibleToolRegistry,
  defineSkillArtifact,
  extendToolsetForGap,
  type ExtendToolsetForGapOptions,
  type ProvenToolFactory
} from "@omega/core";

const manifest = {
  name: "text-tools",
  version: "1.0.0",
  description: "Text helpers.",
  tools: [{ name: "word_count", description: "Count words.", inputSchema: {} }]
};
const unsigned = defineSkillArtifact(manifest, { allowedTools: ["word_count"] }); // (1)
const toolFactory: ProvenToolFactory = (proposal) => ({
  name: proposal.proposedName,
  description: proposal.proposedDescription,
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  execute: async (input) => ({ words: String(input.text).split(/\s+/).filter(Boolean).length })
});

export async function main() {
  const registry = createReversibleToolRegistry();
  const base: ExtendToolsetForGapOptions = {
    registry,
    sandbox: new NoopSandbox(),
    validateInSandbox: () => ({ ok: true }),
    artifact: unsigned,
    toolFactory,
    codegenPort: { // (2)
      generateImplementationRef: (gap) => `repo://tools/${gap.capability}.ts`,
      generateImprovementRef: (stats) => `repo://tools/${stats.toolName}.next.ts`
    },
    metadata: { requestedBy: "editor-agent" }
  };
  const gap = { capability: "word_count", reason: "No word counter." };
  const attempts: [string, ExtendToolsetForGapOptions][] = [
    ["sandbox fails", { ...base,
      validateInSandbox: () => ({ ok: false, reason: "exit 1", detail: { stderr: "TypeError" } })
    }], // (3)
    ["unsigned, default", base], // (4)
    ["unsigned, scan fails", { ...base, verification: { requireSignature: false,
      scan: () => ({ ok: false, reason: "calls fetch" }) } }], // (5)
    ["unsigned, allowed", { ...base, verification: { requireSignature: false } }],
    ["same name again", { ...base, verification: { requireSignature: false } }] // (6)
  ];
  const lines: string[] = [];
  for (const [label, options] of attempts) {
    const receipt = await extendToolsetForGap(gap, options);
    lines.push(`${label.padEnd(20)} applied=${receipt.applied}` +
      (receipt.blockedGate ? ` gate=${receipt.blockedGate}: ${receipt.blockedReason}` : ""));
    if (receipt.applied) {
      lines.push(`  implementationRef=${receipt.proposal.implementationRef} ` +
        `metadata=${JSON.stringify(receipt.metadata)} reversible=${receipt.reversible}`);
    }
  }
  const counted = await registry.get("word_count")?.execute({ text: "one two three" }, {} as never);
  lines.push(`word_count("one two three") = ${JSON.stringify(counted)}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
