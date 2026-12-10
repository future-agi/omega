// AgentDeploymentHealthCheckOptions: `checkAgentDeploymentTarget(target, options)` sends one GET to
// the target's healthUrl and grades the answer. Here the target is a running reference node
// (examples/multinode/node.mjs), whose `/healthz` answers 200 with its node id.
import { setTimeout as sleep } from "node:timers/promises";
import { checkAgentDeploymentTarget, type AgentDeploymentTarget } from "@omega/core";

export async function main(nodeUrl: string) {
  const target: AgentDeploymentTarget = {
    id: "node-a",
    kind: "local_server",
    status: "planned",
    healthUrl: `${nodeUrl}/healthz` // (1)
  };
  const results = {
    anyOk: await checkAgentDeploymentTarget(target), // (2)
    thisNode: await checkAgentDeploymentTarget(target, {
      expectedStatus: 200, // (3)
      expectedBodyContains: ['"ok":true', '"nodeId":"node-a"'], // (4)
      checkedAt: "2026-09-26T09:00:00.000Z" // (5)
    }),
    otherNode: await checkAgentDeploymentTarget(target, {
      expectedBodyContains: '"nodeId":"node-b"'
    }),
    noContent: await checkAgentDeploymentTarget(target, { expectedStatus: 204 }),
    slow: await checkAgentDeploymentTarget(target, {
      timeoutMs: 100, // (6)
      fetch: async (url, init) => {
        await sleep(1_000, undefined, { signal: init?.signal ?? undefined }); // (7)
        return fetch(url, init);
      }
    })
  };
  for (const [name, { status, statusCode, error, summary }] of Object.entries(results)) {
    console.log(`${name}: ${status} ${statusCode ?? "-"} ${error ?? summary}`);
  }
  return results;
}
