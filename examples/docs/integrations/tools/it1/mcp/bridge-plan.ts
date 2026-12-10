// Bridge plans: how a server's tools would be registered, before anything is registered.
import { fileURLToPath } from "node:url";
import { McpStdioClient, planMcpToolBridge, type McpToolBridgeTarget } from "@omega/core";

const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

const CASES: readonly [boolean, McpToolBridgeTarget][] = [
  [false, "server"],
  [true, "server"],
  [true, "frontend"]
];

export async function main() {
  const client = new McpStdioClient({ command: process.execPath, args: [NOTES_SERVER] });
  const plans = [];
  try {
    for (const [trustedServer, bridgeTarget] of CASES) {
      const plan = await planMcpToolBridge(client, {
        source: "notes",
        namePrefix: "notes_",
        trustedServer, // (1)
        bridgeTarget // (2)
      });
      const { totalTools, approvalRequiredTools, reviewRequiredTools } = plan.summary;
      console.log(`trusted=${trustedServer} target=${bridgeTarget}: ${totalTools} tools, ` +
        `${approvalRequiredTools} need approval, ${reviewRequiredTools} need review`);
      for (const tool of plan.tools) {
        const { omegaName, risk, bridge } = tool;
        console.log(`  ${omegaName.padEnd(16)} ${risk.padEnd(4)} ${bridge.registration}`);
      }
      plans.push(plan);
    }
  } finally {
    await client.close();
  }
  return plans;
}

if (process.argv[1] === import.meta.filename) await main();
