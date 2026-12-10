// Fan out over a list known only at run time: a map step runs one workflow per item, at most
// `maxConcurrency` at once, and returns their results in item order.
import {
  createOmega,
  defineWorkflow,
  inputStep,
  mapStep,
  outputStep,
  tool,
  toolStep
} from "@omega/core";

export async function main() {
  let running = 0;
  let mostAtOnce = 0;
  const classify = tool({
    name: "classify_ticket",
    description: "Classify one support ticket.",
    inputSchema: { text: "string" },
    execute: async ({ text }: { text: string }) => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      await new Promise((resolve) => setTimeout(resolve, 25));
      running -= 1;
      return /refund|charged/i.test(text) ? "billing" : "general";
    }
  });

  const triageOne = defineWorkflow({
    name: "Triage one ticket", // (1)
    steps: [inputStep(), toolStep("classify", classify, { arguments: { text: "{{input.text}}" } })]
  });
  const triage = defineWorkflow({
    name: "Triage the inbox",
    steps: [
      inputStep(),
      mapStep("each", triageOne, { inputFrom: "input.tickets", maxConcurrency: 2 }), // (2)
      outputStep("final", { inputFrom: "nodes.each" }) // (3)
    ]
  });

  const tickets = [
    { text: "Please refund my order." },
    { text: "How do I export a CSV?" },
    { text: "I was charged twice." },
    { text: "The app is slow today." }
  ];
  const run = await createOmega().runWorkflow(triage, { tickets });
  const children = run.steps.find((step) => step.nodeId === "each")!.childRuns!;
  console.log(JSON.stringify(run.output));
  console.log(`${children.length} child runs, at most ${mostAtOnce} at once`);
  return { run, mostAtOnce };
}

if (process.argv[1] === import.meta.filename) await main();
