// Continue a conversation: result.state is plain JSON. Save it, parse it back, and pass it as
// continueFrom to carry on with the same team. Round-robin runs on the echo model; group chat needs
// bids written as JSON, so its members are a scripted model.
import {
  agent, createGroupChat, createOmega, createRoundRobinSwarm,
  type GroupChatState, type ModelRequest, type RoundRobinSwarmState
} from "@omega/core";
import { functionModel } from "@omega/core/testing";

export async function roundRobin() {
  const team = ["writer", "editor"].map((id) => {
    return { id, name: id, instructions: `You are the ${id}.`, model: "echo", tools: [] };
  });
  const swarm = createRoundRobinSwarm({ app: createOmega({ agents: team }), agents: ["writer", "editor"], rounds: 1 });

  const first = await swarm.run("Draft the note.");
  const saved = JSON.stringify(first.state); // (1)
  const second = await swarm.run("Shorten it to 20 words.", {
    continueFrom: JSON.parse(saved) as RoundRobinSwarmState // (2)
  });

  // Echo answers with its prompt, so the first turn of the second run shows what the writer saw.
  const prompt = second.transcript[0]!.content;
  return {
    secondRounds: second.transcript.map((turn) => turn.round), // (3)
    roundsRun: second.rounds,
    savedTurns: second.state.transcript.length,
    seen: prompt.split("\n").filter((line) => /^\[(task|round) /.test(line)).map((line) => line.slice(0, 32))
  };
}

export async function groupChat() {
  const bids: { turn: number; earlierTasks: string[] }[] = [];
  const model = functionModel({
    id: "scripted-bidders",
    respond: (request: ModelRequest) => {
      const input = JSON.parse(String(request.messages.filter((m) => m.role === "user").at(-1)?.content));
      if (request.agent.id === "planner") bids.push({ turn: input.turn, earlierTasks: input.earlierTasks ?? [] });
      return JSON.stringify({ score: request.agent.id === "planner" ? 0.9 : 0.8, message: `${request.agent.id} turn ${input.turn}` });
    }
  });
  const agents = ["planner", "critic"].map((id) => {
    return agent({ id, name: id, instructions: "Bid to contribute.", model: model.id, tools: [], memory: false });
  });
  const chat = createGroupChat({ agents, providers: [model], members: ["planner", "critic"], maxMessages: 1 });

  const first = await chat.run("Draft the note.");
  const second = await chat.run("Shorten it to 20 words.", {
    continueFrom: JSON.parse(JSON.stringify(first.state)) as GroupChatState
  });
  return {
    firstSpeaker: first.transcript[0]!.agentId,
    secondSpeaker: second.transcript[0]!.agentId, // (1)
    secondTurn: second.transcript[0]!.turn,
    earlierTasks: bids.at(-1)!.earlierTasks
  };
}

export async function main() {
  return { roundRobin: await roundRobin(), groupChat: await groupChat() };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
