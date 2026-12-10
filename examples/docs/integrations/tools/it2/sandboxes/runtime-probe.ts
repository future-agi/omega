// Check a container runtime before you depend on it: isContainerRuntimeAvailable runs one
// throwaway container and reports whether it really ran, and if not, why.
import { isContainerRuntimeAvailable } from "@omega/core";

export async function main(binaryPath = "docker", image = "alpine:latest") {
  const probe = await isContainerRuntimeAvailable({ binaryPath, image, timeoutMs: 20_000 }); // (1)
  const state = probe.available ? "ready" : probe.reason;
  console.log(`${probe.binaryPath} with ${probe.image}: ${state}`);
  return probe; // (2)
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
