// OmegaLocalWorkflowRuntimeProviderConfig token, allowedOrigins and maxRequestBytes: what the provider
// refuses before any handler runs, and the bearer token a caller sends.
import { startOmegaLocalWorkflowRuntimeProvider } from "@omega/workflow-local-provider";

const packet = JSON.stringify({
  protocol: "omega-runtime-adapter-bridge/v0",
  adapterId: "invoice-batch",
  invocation: { operation: "workflow_run", objective: "Check invoices" }
});

export async function main() {
  const provider = await startOmegaLocalWorkflowRuntimeProvider({
    id: "invoice-batch",
    token: "invoice-batch-token-2026", // (1)
    allowedOrigins: ["https://ops.example.com"], // (2)
    maxRequestBytes: 64 * 1024 // (3)
  });
  const json = { "content-type": "application/json" };
  const signed = { ...json, ...provider.headers }; // (4)
  const tries: Record<string, { headers: Record<string, string>; body?: string }> = {
    "no token": { headers: json },
    "the token": { headers: signed },
    "text/plain": { headers: { ...signed, "content-type": "text/plain" } },
    "other origin": { headers: { ...signed, origin: "https://evil.example" } },
    "allowed origin": { headers: { ...signed, origin: "https://ops.example.com" } },
    "100 KB body": { headers: signed, body: " ".repeat(100 * 1024) + packet }
  };
  const answers: Record<string, number> = {};
  try {
    for (const [label, { headers, body }] of Object.entries(tries)) {
      const response = await fetch(provider.url, { method: "POST", headers, body: body ?? packet });
      answers[label] = response.status;
      console.log(`${label.padEnd(14)} ${response.status}`);
    }
    return { provider, answers };
  } finally {
    await provider.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
