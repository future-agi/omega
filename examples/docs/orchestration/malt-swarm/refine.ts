// MaltSwarmOptions: creator, verifiers, refiner and rounds. The creator drafts, two verifiers check the
// draft, one fails it, the refiner revises it and both verifiers pass the revision in round 2.
import { agent, createMaltSwarm, createOmega, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const lastUser = (request: ModelRequest) =>
  String(request.messages.filter((m) => m.role === "user").at(-1)?.content);
const verdict = (pass: boolean, issues: string[] = []) =>
  JSON.stringify({ verdict: pass ? "pass" : "fail", issues });

export async function main() {
  const model = functionModel({
    id: "scripted",
    respond: (request) => {
      const seen = lastUser(request);
      if (request.agent.id === "writer") return "The sum of 17 and 25 is 41.";
      if (request.agent.id === "editor") return "The sum of 17 and 25 is 42.";
      const revised = seen.includes("is 42");
      if (request.agent.id === "checker") return verdict(revised, revised ? [] : ["17 + 25 is 42."]);
      return verdict(true);
    }
  });
  const app = createOmega({
    agents: ["writer", "checker", "reader", "editor"].map((id) =>
      agent({ id, name: id, instructions: `You are the ${id}.`, model: model.id })
    ),
    providers: [model]
  });
  const swarm = createMaltSwarm(app, {
    creator: "writer", // (1)
    verifiers: ["checker", "reader"], // (2)
    refiner: "editor", // (3)
    rounds: 2 // (4)
  });
  const result = await swarm.run("What is 17 + 25?", { sessionId: "math" });
  const refine = lastUser(model.requests.find((request) => request.agent.id === "editor")!);
  return {
    text: result.text,
    final: result.final,
    rounds: result.rounds,
    failures: result.failures,
    calls: model.requests.map((request) => request.agent.id),
    finalSession: result.output.sessionId,
    editorSaw: JSON.parse(refine.slice(refine.indexOf("\n{") + 1))
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
