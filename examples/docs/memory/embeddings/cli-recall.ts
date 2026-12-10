// Semantic recall in the `omega` CLI with a local Ollama server: OMEGA_SEMANTIC_RECALL=1 opts in,
// OMEGA_EMBEDDER=ollama names the provider, and a stand-in for Ollama answers on 127.0.0.1. The
// question shares no word with the record it finds. Each command runs in a fresh home directory.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { CliSession } from "../../help/troubleshooting/hl1/omega-cli.ts";
import { startEmbeddingsStandIn } from "./embeddings-stand-in.ts";

export async function main() {
  const server = await startEmbeddingsStandIn(768);
  const cli = new CliSession();
  try {
    const env = {
      OMEGA_SEMANTIC_RECALL: "1",
      OMEGA_EMBEDDER: "ollama",
      OMEGA_EMBEDDING_BASE_URL: `${server.url}/v1` // Ollama's default is http://localhost:11434/v1
    };
    // The session sets OMEGA_OFFLINE=1, which keeps recall lexical; clear it. Nothing here leaves loopback.
    const hiddenEnv = { OMEGA_OFFLINE: "" };
    const scope = ["--workspace-id", "acme"];
    await cli.runAsync(["memory", "put", "--content", "Production deploys need two approvals", "--importance", "0.8", ...scope], { env, hiddenEnv });
    const search = ["memory", "search", "--query", "who signs off a release?", ...scope];
    await cli.runAsync(search, { env, hiddenEnv });
    // Without the opt-in, recall is lexical: the question shares no word with the record.
    const { OMEGA_SEMANTIC_RECALL: _optIn, ...withoutOptIn } = env;
    await cli.runAsync(search, { env: withoutOptIn, hiddenEnv, hidden: true });
    return { transcript: cli.transcript, runs: cli.runs, requests: server.requests };
  } finally {
    cli.dispose();
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).transcript);
