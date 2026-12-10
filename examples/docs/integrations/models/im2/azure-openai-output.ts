// The output block under "Minimal example" on integrations/models/azure-openai: runs azure-openai.ts
// against recorded Azure OpenAI replies (no key, no network) and prints where each request went and
// what it carried.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { AZURE_DOCS_ENDPOINT, AZURE_ENDPOINT_ENV, MODELS } from "../../../_shared/models.ts";
import { main as example } from "./azure-openai.ts";
import { describeRun } from "./vendor-wire.ts";

export const main = () =>
  describeRun("AZURE_OPENAI_API_KEY", MODELS.azure, example, { [AZURE_ENDPOINT_ENV]: AZURE_DOCS_ENDPOINT });

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
