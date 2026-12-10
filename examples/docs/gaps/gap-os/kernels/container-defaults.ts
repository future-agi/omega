// What a container sandbox starts with when you set nothing: the provider's resolved policy, and
// the `docker run` arguments it builds from that policy for one command. No container is started.
import {
  CONTAINER_WORKSPACE_MOUNT,
  buildRunArgs,
  createContainerSandboxProvider
} from "@omega/core/harness-os-sandbox-docker";

export async function main() {
  const policy = createContainerSandboxProvider({ user: null }).isolationPolicy; // (1)
  const argv = buildRunArgs(policy, {
    containerName: "omega-ws-1",
    workspaceId: "ws-1",
    providerId: "provider-1",
    ownershipNonce: "owner-1",
    launchNonce: "launch-1",
    workspaceHostRoot: "/srv/omega/ws-1",
    containerWorkdir: CONTAINER_WORKSPACE_MOUNT,
    network: policy.network,
    envArgs: [],
    command: "node",
    commandArgs: ["build.js"]
  });
  const isolation = argv.slice(argv.indexOf("--network"), argv.indexOf("-v")); // (2)
  console.log(`docker ${argv[0]} ... ${isolation.join(" ")} ... ${policy.image} node build.js`);
  return { policy, argv };
}

if (process.argv[1] === import.meta.filename) await main();
