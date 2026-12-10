// GitHub's official MCP server over stdio: the `github` catalog entry starts it with
// `docker run -i --rm -e GITHUB_PERSONAL_ACCESS_TOKEN ghcr.io/github/github-mcp-server`.
import { connectAndRegisterMcpServer, ToolRegistry } from "@omega/core";

export async function main(token: string, grants: Record<string, string> = {}) {
  const registry = new ToolRegistry();
  const github = await connectAndRegisterMcpServer("github", registry, { // (1)
    env: { ...grants, GITHUB_PERSONAL_ACCESS_TOKEN: token } // (2)
  });
  console.log(`registered: ${github.toolNames.join(", ")}`); // (3) untrusted tools: a run needs approval
  return { github, registry };
}

// Run directly, it starts the container with the token in GITHUB_PERSONAL_ACCESS_TOKEN.
if (process.argv[1] === import.meta.filename) {
  const { github } = await main(process.env.GITHUB_PERSONAL_ACCESS_TOKEN ?? "");
  await github.client.close?.();
}
