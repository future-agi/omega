// MemoryGraphExpandOptions: how far an expansion walks (`depth`), how fast scores fall (`hopDecay`),
// how many memories it returns (`maxEvents`), and which entities are too common to follow
// (`specificity`). `visibility`, the gate, is required: `MEMORY_GRAPH_UNGATED` walks every memory.
import { createMemoryGraphIndex, MEMORY_GRAPH_UNGATED } from "@omega/memory";

const chain = [
  { id: "m1", text: "Vega Cluster runs the nightly ETL job." },
  { id: "m2", text: "The nightly ETL job feeds the pricing model." },
  { id: "m3", text: "The pricing model sets list prices every Monday." }
];
const common = ["Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((day, i) => ({
  id: `c${i + 1}`,
  text: `Acme Corp shipped the ${day} order.` // every memory names Acme Corp
}));

export async function main() {
  const index = createMemoryGraphIndex();
  await index.ingest([...chain, ...common]);
  const every = { visibility: MEMORY_GRAPH_UNGATED };
  const ids = async (query: string, options = {}) => {
    const expansion = await index.expand(query, { ...every, ...options });
    return expansion.events.map((hit) => `${hit.eventId}:${hit.score}`);
  };

  const q = "What depends on Vega Cluster?";
  const acme = await index.expand("Acme Corp", every); // (4)
  return {
    depth0: await ids(q, { depth: 0 }), // (1)
    depth1: await ids(q, { depth: 1 }),
    hopDecay: await ids(q, { hopDecay: 0.25 }), // (2)
    maxEvents: await ids(q, { maxEvents: 2 }), // (3)
    acme: { events: acme.events.length, withheld: acme.withheldEntityIds },
    acmeUnfiltered: (await ids("Acme Corp", { specificity: false })).length, // (5)
    acmeRaised: (await ids("Acme Corp", { specificity: { minSupport: 10 } })).length
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
