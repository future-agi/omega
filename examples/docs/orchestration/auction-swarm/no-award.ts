// The reserve, the fallback and AuctionSwarmError: a bidder that fails is listed in failures; when no
// bid meets the reserve the fallback runs the task, and without a fallback the run throws auction_no_award.
import { agent, AuctionSwarmError, createAuctionSwarm, createOmega, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const lastUser = (request: ModelRequest) =>
  String(request.messages.filter((m) => m.role === "user").at(-1)?.content);

export async function main() {
  const model = functionModel({
    id: "scripted",
    respond: (request) => {
      const id = request.agent.id;
      if (!lastUser(request).includes("Bid for the task")) return `${id} handled it.`;
      if (id === "flaky") return new Error("flaky is down");
      return JSON.stringify({ confidence: 0.2 });
    }
  });
  const app = createOmega({
    agents: ["cautious", "flaky", "generalist"].map((id) =>
      agent({ id, name: id, instructions: "Answer.", model: model.id })
    ),
    providers: [model]
  });
  const bidders = ["cautious", "flaky"];
  const withFallback = await createAuctionSwarm(app, {
    bidders,
    reserve: 0.5,
    fallback: "generalist" // (1)
  }).run("Triage the incident.");

  let noAward: Record<string, unknown> = {};
  try {
    await createAuctionSwarm(app, { bidders, reserve: 0.5 }).run("Triage the incident.");
  } catch (error) {
    if (!(error instanceof AuctionSwarmError)) throw error;
    noAward = { // (2)
      code: error.code,
      bids: error.bids.map((bid) => bid.agentId),
      failures: error.failures.map((failure) => failure.agentId)
    };
  }
  return {
    withFallback: {
      winner: withFallback.winner,
      fallback: withFallback.fallback,
      text: withFallback.text,
      bids: withFallback.bids.map((bid) => [bid.agentId, bid.confidence]),
      failures: withFallback.failures.map((failure) => failure.agentId)
    },
    noAward
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
