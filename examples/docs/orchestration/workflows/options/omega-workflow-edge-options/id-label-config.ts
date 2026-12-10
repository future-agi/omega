// OmegaWorkflowEdgeOptions: `id` defaults to `<source>-<target>`, each part lowercased with every
// run of other characters turned into `-`; `label` is kept for display; a condition may also be
// given as `config.condition`, which is used only when `condition` is not set.
import { workflowEdge } from "@omega/core";

export async function main() {
  return [
    workflowEdge("check_stock", "Ship Order"), // (1)
    workflowEdge("review", "publish", { id: "approved", label: "Approved" }),
    workflowEdge("review", "hold", {
      kind: "fallback",
      config: { condition: { path: "output.reason", exists: true }, owner: "ops" } // (2)
    })
  ];
}

if (process.argv[1] === import.meta.filename) await main();
