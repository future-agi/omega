// The options of the tool library's methods: recommendTool, proposeImprovement and proposeForge.
// A run calls only recordToolOutcome and proposeForge(gap), with no options.
import { createEmbodiedToolLoop } from "@omega/core";

export async function main() {
  const lines: string[] = [];
  const library = createEmbodiedToolLoop([
    {
      id: "lookup_order",
      description: "Look up an order",
      capabilityTags: ["order_lookup"],
      primaryInputKey: "orderId",
      primaryOutputKey: "order"
    },
    {
      id: "draft_reply",
      description: "Draft a reply",
      capabilityTags: ["reply"],
      primaryInputKey: "order",
      primaryOutputKey: "text"
    }
  ]);
  for (const outcome of ["success", "failure", "failure"] as const) {
    library.recordToolOutcome("lookup_order", outcome); // (1)
  }

  const lookup = { description: "find an order", requiredCapabilityTags: ["order_lookup"] };
  const loose = library.recommendTool(lookup);
  const strict = library.recommendTool(lookup, { minSuccessRate: 0.5 }); // (2)
  lines.push(`recommendTool:      ${loose.kind}; minSuccessRate 0.5 gives ${strict.kind}`);

  const answer = {
    description: "answer an order question",
    requiredCapabilityTags: ["order_lookup", "reply"]
  };
  const chained = library.recommendTool(answer, {
    gluePort: { generateGlueRef: (ids) => `glue:${ids.join(">")}` }, // (3)
    metadata: { ticket: "T-7" }
  });
  if (chained.kind === "composition") {
    const { composedName, implementationRef, metadata } = chained.proposal;
    lines.push(`composition:        ${composedName}, ${implementationRef}`);
    lines.push(`                    metadata ${JSON.stringify(metadata)}`);
  }

  const improve = library.proposeImprovement("lookup_order"); // (4)
  const tolerant = library.proposeImprovement("lookup_order", { improvementThreshold: 0.3 });
  lines.push(`proposeImprovement: ${improve?.proposedVersion}, ${improve?.implementationRef}`);
  lines.push(`                    improvementThreshold 0.3 gives ${tolerant}`);

  const gap = { capability: "refund order", reason: "no tool can refund" };
  const codegenPort = {
    generateImplementationRef: () => "codegen:refund_order", // (5)
    generateImprovementRef: () => "codegen:improved"
  };
  const stub = library.proposeForge(gap);
  const generated = library.proposeForge(gap, { codegenPort, metadata: { owner: "billing" } });
  lines.push(`proposeForge:       ${stub.proposedName}, ${stub.implementationRef}`);
  lines.push(`                    with codegenPort ${generated.implementationRef}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
