// Vercel: an agent that finds a failed build, reads its log, checks which environment variable names the
// project has, and redeploys the last good preview. Reads run freely; every write waits for approveTool,
// which here approves a redeploy to the preview target and refuses everything else.
import { createVercelTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.VERCEL_TOKEN;
  if (!token) throw new Error("Set VERCEL_TOKEN to a Vercel access token scoped to one team or project.");
  const vercel = createVercelTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Deployer",
      instructions: "Find the failed deployments of the docs project, read the failed build's log, then redeploy the last good preview.",
      model: "openai:gpt-4o-mini",
      tools: vercel
    },
    "The docs project (prj_docs1) has failing builds. Redeploy the last good preview.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "vercel_redeploy_deployment" && request.arguments.target !== "production"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "preview redeploys are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
