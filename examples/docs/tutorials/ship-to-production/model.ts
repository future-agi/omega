// Ship to production: how the desk's `vendor:model` id becomes a model provider. An app registers
// only the providers you pass; this builds one for every vendor `createProviderFromModel` knows,
// and for Gemini on Vertex AI, which signs in with a service-account key file, not an API key.
import { readFileSync } from "node:fs";
import {
  createProviderFromModel,
  createVertexGeminiProvider,
  requireVertexCredentialsPath
} from "@future-agi/omega-core";

export function providerFromModel(model: string, env: NodeJS.ProcessEnv = process.env) {
  if (!model.startsWith("vertex:")) return createProviderFromModel(model); // (1)
  const key = JSON.parse(readFileSync(requireVertexCredentialsPath(env), "utf8")); // (2)
  return createVertexGeminiProvider({
    serviceAccount: key,
    project: env.OMEGA_VERTEX_PROJECT || key.project_id,
    location: "global", // (3)
    model: model.slice("vertex:".length),
    reasoningEffort: "" // (4)
  });
}
