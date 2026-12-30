// Voice agent tutorial: how a `vendor:model` id becomes a model provider. `runAgent` builds the
// providers of the vendors it knows by itself; this adds Gemini on Vertex AI, which signs in with a
// service-account key file instead of an API key.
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
