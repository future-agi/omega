// A kit module on integrations/models/bring-your-own-provider: what `omega model kit <module>` and
// `omega-model-provider-kit run <module>` load. The default export gets the command's arguments and
// environment, and returns the conformance kit's options for the adapter.
import type { OmegaModelProviderKitCliContext } from "@omega/model-provider-adapter/cli";
import { inHouseModel } from "./in-house.ts";

export default function kit(context: OmegaModelProviderKitCliContext) {
  const apiKey = context.env.IN_HOUSE_API_KEY ?? ""; // (1)
  return {
    provider: inHouseModel("https://llm.internal.example/v1", apiKey),
    live: context.args.includes("--live"), // (2)
    redactionSecrets: [apiKey]
  };
}

export async function main() {
  const { modelProviderKitCli } = await import("@omega/model-provider-adapter/cli");
  return modelProviderKitCli(["run", import.meta.filename, "--live", "--json"]);
}

if (process.argv[1] === import.meta.filename) process.exitCode = await main();
