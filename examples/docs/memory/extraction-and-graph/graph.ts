// A graph over three memories: a question that names only the first one reaches the other two
// through the entities they share, and every hit says which entity it came through.
import { createMemoryGraphIndex, MEMORY_GRAPH_UNGATED } from "@omega/memory";

const memories = [
  { id: "m1", text: "Vega Cluster runs the nightly ETL job." },
  { id: "m2", text: "The nightly ETL job feeds the pricing model." },
  { id: "m3", text: "The pricing model sets list prices every Monday." }
];

export async function main() {
  const index = createMemoryGraphIndex(); // (1)
  await index.ingest(memories); // (2)

  const expansion = await index.expand("What depends on Vega Cluster?", {
    visibility: MEMORY_GRAPH_UNGATED // (3)
  });
  for (const hit of expansion.events) {
    console.log(`${hit.eventId}: hops ${hit.hops}, score ${hit.score}, via ${hit.viaEntityId}`);
  }
  const hidden = await index.expand("What depends on Vega Cluster?", {
    visibility: { isVisible: (id) => id !== "m2" } // (4)
  });
  console.log(`without m2: ${hidden.events.map((hit) => hit.eventId).join(", ")}`);
  console.log(JSON.stringify(index.summary()));
  return { expansion, hidden };
}

if (process.argv[1] === import.meta.filename) await main();
