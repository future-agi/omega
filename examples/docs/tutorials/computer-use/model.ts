// The model a step uses when you run its file yourself: a real vision model.
//   OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=/path/to/key.json node <step>.ts   Gemini on Vertex AI
//   node <step>.ts anthropic:claude-sonnet-4-6                                  another vendor:model id, which wins
// The keyless Checkpoints never call this: checkpoint.ts passes a scripted model to each step.
import { readFileSync } from "node:fs";
import {
  createProviderFromModel,
  createVertexGeminiProvider,
  requireVertexCredentialsPath,
  type ModelProvider
} from "@future-agi/omega-core";

export function providerFromCommandLine(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): ModelProvider {
  const id = argv.slice(2).find((arg) => /^[a-z]+:/.test(arg)); // a vendor:model argument wins
  if (id !== undefined) return createProviderFromModel(id);
  if (env.OMEGA_LIVE_VERTEX === "1") {
    const key = JSON.parse(readFileSync(requireVertexCredentialsPath(env), "utf8"));
    return createVertexGeminiProvider({
      serviceAccount: key,
      project: env.OMEGA_VERTEX_PROJECT || key.project_id,
      location: "global",
      model: "gemini-3.5-flash",
      reasoningEffort: "",
      toolResultImageBridge: "user-message" // the screenshots reach the model
    });
  }
  const hint = "or set OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI";
  throw new Error(`Pass a vision model's vendor:model id, ${hint}.`);
}
