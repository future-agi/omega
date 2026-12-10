// A Vertex AI token source built by hand: createServiceAccountTokenSource with its own scope, refresh
// margin, clock and fetch, passed to the provider as tokenSource.
import {
  createServiceAccountTokenSource,
  createVertexGeminiProvider,
  runAgent,
  type ServiceAccount
} from "@omega/core";

export async function main(serviceAccount: ServiceAccount, fetchThroughProxy: typeof fetch, now = Date.now) {
  const tokenSource = createServiceAccountTokenSource(serviceAccount, {
    scope: "https://www.googleapis.com/auth/cloud-platform", // (1)
    skewSeconds: 300, // (2)
    fetch: fetchThroughProxy, // (3)
    now // (4)
  });
  const gemini = createVertexGeminiProvider({
    project: "my-project",
    location: "global",
    model: "gemini-3.5-flash",
    tokenSource // (5)
  });
  const ask = (question: string) =>
    runAgent(
      { name: "Helper", instructions: "Answer in one sentence.", model: gemini.id },
      question,
      { providers: [gemini] }
    );
  return [await ask("Capital of Portugal?"), await ask("Capital of Spain?")];
}
