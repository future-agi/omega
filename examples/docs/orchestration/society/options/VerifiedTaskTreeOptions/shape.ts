// VerifiedTaskTreeOptions: maxDepth, depthPolicy, maxAttemptsPerNode, deadRouteThreshold,
// concurrency and concurrencyOf. The sum tree from ports.ts: how often the root is tried, whether
// it may split, and how many terms are solved at once.
import { runVerifiedTaskTree, type VerifiedTaskTreeOptions } from "@omega/core";
import { sumPorts } from "./ports.ts";

async function tree(options: Partial<VerifiedTaskTreeOptions>) {
  const ports = sumPorts();
  let inFlight = 0;
  let peak = 0;
  const result = await runVerifiedTaskTree("2+3+4+5", {
    ...ports,
    solve: async (node, ctx) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return ports.solve(node, ctx);
    },
    ...options
  });
  return { verified: result.verified, rootAttempts: result.root.attempts, peakSolving: peak };
}

export async function main() {
  return {
    defaults: await tree({}), // (1)
    oneTry: await tree({ maxAttemptsPerNode: 1 }),
    patientRoute: await tree({ deadRouteThreshold: 3 }), // (2)
    noSplit: await tree({ maxDepth: 0 }),
    policySplit: await tree({ maxDepth: 0, depthPolicy: (node) => node.depth === 0 }), // (3)
    serial: await tree({ concurrency: 1 }),
    pairs: await tree({ concurrencyOf: ({ children }) => Math.min(2, children.length) }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
