// The provider a tutorial step uses when you run its file yourself, with a real model:
//   node <step>.ts                         OpenAI (OPENAI_API_KEY)
//   node <step>.ts anthropic:claude-sonnet-4-6
//   OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=/path/to/key.json node <step>.ts   Gemini on Vertex AI
// Step 6 also needs an embedder, which `--embedder` picks:
//   node 06-by-meaning.ts                      nomic-embed-text on a local Ollama server
//   node 06-by-meaning.ts --embedder=openai    OpenAI's text-embedding-3-small (OPENAI_API_KEY)
//   node 06-by-meaning.ts --embedder=vertex    Vertex AI (OMEGA_VERTEX_CREDS)
// The keyless tests never call these: they pass their own provider and embedder to each step's main().
import { readFileSync } from "node:fs";
import {
  createOpenAIEmbedder,
  createServiceAccountTokenSource,
  createVertexEmbedder,
  requireVertexCredentialsPath,
  type ModelProvider,
  type ServiceAccount
} from "@future-agi/omega-core";
import { createLiveModel, liveModelSpec } from "@future-agi/omega-core/testing";
import type { MemoryEmbedder } from "@future-agi/omega-memory";

/**
 * The `vendor:model` id on the command line, else the one OMEGA_LIVE_MODEL names, else Gemini on Vertex AI
 * when OMEGA_LIVE_VERTEX=1, else OpenAI. A missing key stops the run with the variable's name before any
 * request leaves, instead of the vendor's 401.
 */
export function providerFromCommandLine(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): ModelProvider {
  const model = argv.slice(2).find((arg) => /^[a-z]+:/.test(arg));
  const otherwise = `pass another vendor:model id: see "Run it on a real model" on the tutorial's page`;
  return createLiveModel(model ?? liveModelSpec(env) ?? "openai:gpt-6-luna", { env, otherwise });
}

/** The embedder `--embedder=<ollama|openai|vertex>` names; Ollama on this machine when there is none. */
export function embedderFromCommandLine(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): MemoryEmbedder {
  const choice = argv.find((arg) => arg.startsWith("--embedder="))?.slice("--embedder=".length) ?? "ollama";
  const onFallback = (reason: string) => console.warn(`No embeddings, so recall matched words only: ${reason}`);
  // Step 6's localEmbedder(), built here rather than imported: 06-by-meaning.ts imports steps 2 and 3,
  // which import this file when they run as programs, and that cycle would stop them before they start.
  if (choice === "ollama") {
    return createOpenAIEmbedder({ baseUrl: "http://localhost:11434/v1", model: "nomic-embed-text", onFallback });
  }
  if (choice === "openai") {
    return createOpenAIEmbedder({ ...(env.OPENAI_API_KEY !== undefined ? { apiKey: env.OPENAI_API_KEY } : {}), onFallback });
  }
  if (choice === "vertex") {
    const key = JSON.parse(readFileSync(requireVertexCredentialsPath(env), "utf8")) as ServiceAccount & { project_id?: string };
    const project = env.OMEGA_VERTEX_PROJECT || key.project_id;
    if (!project) throw new Error("The Vertex AI embedder needs OMEGA_VERTEX_PROJECT or a key file with project_id.");
    return createVertexEmbedder({
      project,
      getToken: createServiceAccountTokenSource(key),
      onFallback
    });
  }
  throw new Error(`Unknown --embedder=${choice}; use ollama, openai or vertex.`);
}
