// VerifiedTaskTreeOptions: signal and budget. The sum ports of ports.ts split "2+3+4+5" into its terms; every
// port call is counted on the node that made it and on all its ancestors, and the tree stops when its signal
// aborts or a budget limit is reached.
import { runVerifiedTaskTree, type VerifiedTaskTreeOptions } from "@omega/core";
import { sumPorts } from "./ports.ts";

async function tree(options: Partial<VerifiedTaskTreeOptions>) {
  const result = await runVerifiedTaskTree("2+3+4+5", { ...sumPorts(), ...options });
  return { verified: result.verified, reason: result.reason ?? null, usage: result.usage, rootUsage: result.root.usage };
}

export async function main() {
  const controller = new AbortController();
  let solves = 0;
  const stopped = await runVerifiedTaskTree("2+3+4+5", {
    ...sumPorts(),
    signal: controller.signal, // (1)
    solve: async (node, ctx) => {
      solves += 1;
      if (solves === 2) controller.abort(new Error("the user pressed stop"));
      return sumPorts().solve(node, ctx);
    }
  }).then(() => "finished", (error: Error) => `${error.name}: ${error.message}`);

  const reportsTokens: Partial<VerifiedTaskTreeOptions> = {
    solve: async (node, ctx) => ({ ...(await sumPorts().solve(node, ctx)), usage: { totalTokens: 100 } }) // (2)
  };

  return {
    open: await tree({}),
    stopped: { result: stopped, solves },
    fewCalls: await tree({ budget: { maxCalls: 4 } }), // (3)
    fewTokens: await tree({ ...reportsTokens, concurrency: 1, budget: { maxTokens: 250 } }),
    fewNodes: await tree({ budget: { maxNodes: 3 } }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
