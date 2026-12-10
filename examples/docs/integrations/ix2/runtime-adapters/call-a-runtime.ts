// Runtime adapters page, minimal example: describe an external runtime with a manifest, send it one
// job over the bridge with a credential read from the environment, and poll for the result.
import {
  createEnvironmentOmegaSecretProvider,
  createOmegaRuntimeAdapterManifest,
  dispatchOmegaRuntimeAdapterBridge,
  pollOmegaRuntimeAdapterInvocationStatus
} from "@omega/core";

export async function main(baseUrl: string, env = process.env) {
  const manifest = createOmegaRuntimeAdapterManifest({
    id: "incident-summarizer",
    kind: "agent_runtime",
    runtimeProtocols: ["webhook"],
    capabilities: ["agent_run", "trace_export"],
    endpoint: `${baseUrl}/invoke`, // (1)
    statusEndpoint: `${baseUrl}/status/{invocationId}`,
    requiredCredentialRefs: ["credential:summarizer-token"] // (2)
  });
  const credentialProvider = createEnvironmentOmegaSecretProvider({ env }); // (3)

  const sent = await dispatchOmegaRuntimeAdapterBridge(
    manifest,
    {
      id: "incident-42",
      operation: "agent_run",
      objective: "Summarize the incident",
      input: "db-2 failed over at 09:12"
    },
    { credentialProvider }
  );
  console.log(`dispatch: ${sent.invocation.status}`); // (4)

  const polled = await pollOmegaRuntimeAdapterInvocationStatus(manifest, sent.invocation, {
    credentialProvider
  });
  console.log(`poll: ${polled.invocation.status}: ${polled.invocation.output}`);
  return { manifest, sent, polled };
}
