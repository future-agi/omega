import {
  MemoryTemporalError,
  classifyTemporalRelationship,
  createBitemporalEnvelope,
  findValidTimeDiscontinuity,
  planSupersession,
  type TemporalFactSide,
  type TemporalSourceAuthority
} from "@omega/memory";

const side = (
  id: string, validFrom: string, authority: TemporalSourceAuthority, validTo?: string
): TemporalFactSide => ({
  id,
  authority,
  envelope: createBitemporalEnvelope({
    validFrom, recordedAt: validFrom, ...(validTo ? { validTo } : {})
  })
});

export async function main() {
  const held = side("limit-5k", "2025-01-01", "human");
  const cases: Record<string, TemporalFactSide> = {
    "later, as trusted": side("limit-12k", "2026-01-01", "human"), // (1)
    "later, less trusted": side("limit-12k", "2026-01-01", "unverified"), // (2)
    "earlier start": side("limit-12k", "2024-06-01", "human") // (3)
  };
  const classes: Record<string, string> = {};
  for (const [label, incoming] of Object.entries(cases)) {
    const { conflictClass, requiredAuthority } = classifyTemporalRelationship(held, incoming);
    classes[label] = `${conflictClass}, ${requiredAuthority}`;
    console.log(`${label}: ${classes[label]}`);
  }

  const boxed = side("promo-q1", "2026-01-01", "human", "2026-04-01");
  let refused = "";
  try {
    planSupersession(boxed, side("promo-march", "2026-03-01", "human")); // (4)
  } catch (error) {
    if (!(error instanceof MemoryTemporalError)) throw error;
    refused = error.code;
  }
  console.log(`overlapping intervals: ${refused}`);

  const plan = planSupersession(held, cases["later, as trusted"]!);
  const { validTo, invalidatedAt, supersededBy } = plan.heldEnvelope; // (5)
  console.log(`held: validTo ${validTo}, invalidatedAt ${invalidatedAt}, by ${supersededBy}`);
  const gap = findValidTimeDiscontinuity([plan.heldEnvelope, plan.incomingEnvelope]); // (6)
  console.log(`gaps or overlaps in the chain: ${gap === undefined ? "none" : gap.kind}`);
  return { classes, refused, plan, gap };
}

if (process.argv[1] === import.meta.filename) await main();
