// Connect GitHub's remote MCP server from code: the `github-remote` catalog entry, a fine-grained
// personal access token sent as the bearer token, and the tools registered under `github.`.
import { connectAndRegisterMcpServer, ToolRegistry } from "@omega/core";

export async function main(token: string) {
  const registry = new ToolRegistry();
  const github = await connectAndRegisterMcpServer("github-remote", registry, { // (1)
    authToken: token, // (2)
    namespace: "github", // (3)
    headers: { "X-MCP-Readonly": "true" } // (4)
  });
  console.log(`registered: ${github.toolNames.join(", ")}`); // (5) untrusted tools: a run needs approval
  return { github, registry };
}

// Run directly, it connects to GitHub with the token in GITHUB_PERSONAL_ACCESS_TOKEN.
if (process.argv[1] === import.meta.filename) {
  await main(process.env.GITHUB_PERSONAL_ACCESS_TOKEN ?? "");
}
