// AuctionSwarmOptions and AuctionSwarmResult: three bidders bid on the task with runJson, the best bid
// wins, and only the winner runs the task. The agents share one scripted model that answers by agent id.
import { agent, createAuctionSwarm, createOmega, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const lastUser = (request: ModelRequest) =>
  String(request.messages.filter((m) => m.role === "user").at(-1)?.content);
const bids: Record<string, object> = {
  translator: { confidence: 0.4 },
  writer: { confidence: 0.9, estimate: 3, plan: "Outline, draft, trim." },
  editor: { confidence: 0.9, estimate: 5 }
};

export async function main() {
  const calls: { agent: string; bid: boolean }[] = [];
  const model = functionModel({
    id: "scripted",
    respond: (request) => {
      const bid = lastUser(request).includes("Bid for the task");
      calls.push({ agent: request.agent.id, bid });
      if (bid) return JSON.stringify(bids[request.agent.id]);
      return `${request.agent.id}: three short paragraphs.`;
    }
  });
  const app = createOmega({
    agents: ["translator", "writer", "editor"].map((id) =>
      agent({ id, name: id, instructions: `You are the ${id}.`, model: model.id })
    ),
    providers: [model]
  });
  const auction = createAuctionSwarm(app, {
    bidders: ["translator", "writer", "editor"], // (1)
    reserve: 0.5 // (2)
  });
  const result = await auction.run("Write the launch note.", { sessionId: "launch" });
  return {
    winner: result.winner, // (3)
    fallback: result.fallback,
    text: result.text,
    sessionId: result.output.sessionId, // (4)
    bids: result.bids,
    failures: result.failures,
    calls
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
