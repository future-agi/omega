// redactToolResultSecrets: keep credentials a tool returns out of the model's tool message.
import { runAgent, tool } from "@omega/core";

// A key-shaped value, built here so no credential literal sits in the source.
export const DEPLOY_KEY = ["sk", "live", "4f9a".repeat(7)].join("-");

export const readDeployConfig = tool({
  name: "read_deploy_config",
  description: "Read the deploy configuration of a service.",
  inputSchema: { service: "string" },
  annotations: { readOnly: true },
  execute: ({ service }: { service: string }) => ({
    service,
    region: "eu-west-1",
    apiKey: DEPLOY_KEY // a tool that reads config files will return secrets sooner or later
  })
});

export async function main() {
  return runAgent(
    {
      name: "Deploy helper",
      instructions: "Read the config, then say which region the service runs in.",
      model: "openai:gpt-4o-mini",
      tools: [readDeployConfig]
    },
    "Where does billing run?",
    { redactToolResultSecrets: true } // (1)
  );
}
