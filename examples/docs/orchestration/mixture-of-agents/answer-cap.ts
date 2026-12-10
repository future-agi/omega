// MixtureOfAgentsAnswer and MIXTURE_OF_AGENTS_MAX_ANSWER_CHARS: the result keeps a proposer's full
// answer, but the next prompt carries only its first 8000 UTF-16 code units.
import { agent, createMixtureOfAgents, createOmega, type ModelRequest } from "@omega/core";
import { MIXTURE_OF_AGENTS_MAX_ANSWER_CHARS } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const lastUser = (request: ModelRequest) =>
  String(request.messages.filter((m) => m.role === "user").at(-1)?.content);

export async function main() {
  const model = functionModel({
    respond: (request) => (request.agent.id === "writer" ? "x".repeat(9_000) : "Summary.")
  });
  const app = createOmega({
    agents: ["writer", "editor"].map((id) =>
      agent({ id, name: id, instructions: "Answer.", model: model.id })
    ),
    providers: [model]
  });
  const mixture = createMixtureOfAgents({ app, proposers: ["writer"], aggregator: "editor" });
  const result = await mixture.run("Draft the release notes.");
  const [answer] = result.layers[0]!;
  const prompt = lastUser(model.requests.at(-1)!);
  const forwarded = JSON.parse(prompt.slice(prompt.indexOf("{"))).answers[0].answer as string;
  return {
    cap: MIXTURE_OF_AGENTS_MAX_ANSWER_CHARS,
    agentId: answer!.agentId,
    kept: answer!.answer.length, // (1)
    forwarded: forwarded.length, // (2)
    truncated: answer!.truncated
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
