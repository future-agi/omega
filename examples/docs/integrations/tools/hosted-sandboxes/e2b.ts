// The same provider contract on E2B. Needs E2B_API_KEY in the environment.
import { createE2BSandboxProvider, type E2BOptions } from "@omega/sandbox-hosted-provider";

export async function main(options: E2BOptions = {}) {
  const provider = createE2BSandboxProvider(options); // (1)
  try {
    const workspace = await provider.createWorkspace();
    const result = await provider.exec(workspace, { command: "sh", args: ["-c", "echo $((6 * 7))"] });
    console.log(`6 * 7 in the sandbox -> ${result.stdout.trim()}`);
    return result.stdout.trim();
  } finally {
    await provider.close(); // (2)
  }
}

if (process.argv[1] === import.meta.filename) await main();
