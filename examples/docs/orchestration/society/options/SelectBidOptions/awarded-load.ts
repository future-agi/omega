// SelectBidOptions.awardedLoad: the load each agent already carries breaks a tie on cost, and only
// a tie on cost.
import { selectBid, type SocietyBid } from "@omega/core";

const bid = (agentId: string, cost: number, confidence: number): SocietyBid =>
  ({ agentId, cost, confidence, subtaskId: "summarize" });

export async function main() {
  const tied = [bid("ana", 2, 0.6), bid("cy", 2, 0.8)];
  const cheaper = [bid("ana", 1, 0.6), bid("cy", 2, 0.8)];
  const busyCy = new Map([["cy", 3]]); // (1)
  return {
    tiedNoLoad: selectBid(tied).agentId, // (2)
    tiedCyBusy: selectBid(tied, { awardedLoad: busyCy }).agentId,
    cheaperAnaBusy: selectBid(cheaper, { awardedLoad: new Map([["ana", 9]]) }).agentId // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
