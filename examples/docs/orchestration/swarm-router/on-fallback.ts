// A scripted answer is not a JSON bid. The callback records the switch from group chat to sequential.
import { agent, createOmega, createSwarmRouter } from "@omega/core";
import { functionModel } from "@omega/core/testing";

export async function main() {
  const order: string[] = [];
  const model = functionModel({
    respond: ({ agent: { id } }) => {
      order.push(id);
      return "Summary.";
    }
  });
  const app = createOmega({
    agents: [agent({ id: "researcher", name: "Researcher", instructions: "Answer.", model: model.id })],
    providers: [model]
  });
  const router = createSwarmRouter({
    app,
    type: "group-chat",
    agents: ["researcher"],
    maxMessages: 1,
    fallback: ["sequential"],
    onFallback: ({ from, to }) => { // (1)
      order.push(`${from} -> ${to}`);
    }
  });
  const run = await router.run("Summarize Q3."); // (2)
  return { strategy: run.strategy, order };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
