// Which law a query gets, and why: the classifier reads the query's shape, and each law is a set of
// weights layered under the caller's own policy.
import {
  MEMORY_RETRIEVAL_STRATEGIES,
  classifyMemoryQueryShape,
  planMemoryRetrieval
} from "@omega/memory";

export async function main() {
  const queries = [
    "invoice policy",
    'Who is "Orion"?',
    "Why is the build related to the outage?",
    "When did we move to Berlin?",
    "How many different doctors did I visit?"
  ];
  for (const text of queries) {
    const { strategy, matched } = classifyMemoryQueryShape(text); // (1)
    const cues = matched.join(", ") || "none";
    console.log(`${strategy.padEnd(10)} ${JSON.stringify(text)}  cues: ${cues}`);
  }
  console.log("");
  const laws = MEMORY_RETRIEVAL_STRATEGIES.map((law) => planMemoryRetrieval("", {}, law)); // (2)
  for (const plan of laws) {
    const graph = plan.graphDepth === undefined
      ? ""
      : ` graph depth ${plan.graphDepth}, weight ${plan.graphWeight}`;
    const coverage = plan.coverage === undefined ? "" : ` coverage ${plan.coverage.weight}`;
    console.log(`${plan.strategy.padEnd(10)} ${JSON.stringify(plan.policy)}${graph}${coverage}`);
  }
  return laws;
}

if (process.argv[1] === import.meta.filename) await main();
