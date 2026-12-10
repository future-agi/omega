// run(task, options) forwards signal and the caller's identity to every strategy it tries. An
// aborted signal ends the run with its reason and never starts a fallback.
import { createOmega, createSwarmRouter } from "@omega/core";

export async function main() {
  const team = ["researcher", "critic", "editor"].map((id) => {
    return { id, name: id, instructions: `You are the ${id}.`, model: "echo", tools: [] };
  });
  const app = createOmega({ agents: team });
  const router = createSwarmRouter({
    app,
    type: "majority-voting",
    agents: ["researcher", "critic"],
    fallback: ["sequential"]
  });

  const vote = await router.run("Summarize Q3.", { sessionId: "q3-review", userId: "ana" }); // (1)

  const controller = new AbortController();
  controller.abort(new Error("Cancelled by the user."));
  let aborted = "";
  try {
    await router.run("Summarize Q3.", { signal: controller.signal }); // (2)
  } catch (error) {
    aborted = (error as Error).message;
  }

  let blank = "";
  try {
    await router.run("   ");
  } catch (error) {
    blank = `${(error as Error).name}: ${(error as Error).message}`;
  }
  return {
    strategy: vote.strategy,
    decidedBy: vote.strategy === "majority-voting" ? vote.result.decidedBy : null,
    aborted,
    blank
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
