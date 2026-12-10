// Azure OpenAI live smoke. Runs only when AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY, AZURE_OPENAI_DEPLOYMENT are set; skipped
// otherwise. The docs runner always skips it, even with them set, so CI never calls Azure OpenAI.
//
//   AZURE_OPENAI_ENDPOINT=<value> AZURE_OPENAI_API_KEY=<value> AZURE_OPENAI_DEPLOYMENT=<value> node --import tsx --test examples/docs/integrations/models/live/azure-openai.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "Azure OpenAI",
  file: "azure-openai",
  model: (env) => `azure:${env.AZURE_OPENAI_DEPLOYMENT ?? "my-gpt-4o"}`,
  needs: ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_DEPLOYMENT"],
  hide: ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_DEPLOYMENT"],
  standIn: {"AZURE_OPENAI_ENDPOINT": "https://my-resource.openai.azure.com", "AZURE_OPENAI_API_KEY": "stand-in", "AZURE_OPENAI_DEPLOYMENT": "my-gpt-4o"},
  firstUrl: "https://my-resource.openai.azure.com/openai/deployments/my-gpt-4o/chat/completions?api-version=2024-10-21",
  structuredOutput: "none (the schema travels in the system prompt)"
});
