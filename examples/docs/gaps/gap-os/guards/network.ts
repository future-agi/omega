// Network isolation advisory: a shell tool's result gets a `networkIsolation` note only when the
// command failed with a resolver or route error, so the model stops retrying network commands in a
// shell that has no network. Three command results, as a sandbox returns them.
import { detectShellNetworkIsolation } from "@omega/core";

export const RESULTS = {
  "curl, no DNS": { exitCode: 6, stderr: "curl: (6) Could not resolve host: api.example.com" },
  "curl, HTTP 404": { exitCode: 22, stderr: "curl: (22) The requested URL returned error: 404" },
  "slow download": {
    exitCode: 124,
    stderr: "Could not resolve host: cdn.example.com",
    timedOut: true
  }
};

export async function main() {
  const withAdvisory = (result: (typeof RESULTS)[keyof typeof RESULTS]) => {
    const networkIsolation = detectShellNetworkIsolation(result); // (1)
    return networkIsolation === undefined ? result : { ...result, networkIsolation };
  };
  const shown: Record<string, ReturnType<typeof withAdvisory>> = {};
  for (const [label, result] of Object.entries(RESULTS)) {
    const toolResult = withAdvisory(result);
    shown[label] = toolResult;
    const note = "networkIsolation" in toolResult ? toolResult.networkIsolation.signature : "none";
    console.log(`${label}: advisory ${note}`); // (2)
  }
  return shown;
}

if (process.argv[1] === import.meta.filename) await main();
