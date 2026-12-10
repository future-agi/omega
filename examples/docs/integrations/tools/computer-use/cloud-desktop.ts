// "Computer use": a desktop in an E2B sandbox in one call. Needs a desktop image as the E2B template to start.
import { createComputerUseAgent, sandboxExecFromProvider, SandboxComputerDesktop } from "@omega/computer-use-provider";
import { createE2BSandboxProvider, type E2BOptions } from "@omega/sandbox-hosted-provider";

export async function main(options: E2BOptions = {}, model = "vertex:gemini-3.5-flash") {
  const provider = createE2BSandboxProvider(options); // (1)
  try {
    const workspace = await provider.createWorkspace(); // (2)
    const desktop = new SandboxComputerDesktop({ exec: sandboxExecFromProvider(provider, workspace) }); // (3)
    try {
      await desktop.start(); // (4)
    } catch (error) {
      return { started: false as const, error: error instanceof Error ? error.message : String(error) };
    }
    const png = await desktop.screenshot(); // (5)
    const agent = createComputerUseAgent({ model, desktop }); // (6)
    return { started: true as const, screen: desktop.screen, screenshotBytes: png.length, tools: agent.tools.length };
  } finally {
    await provider.close(); // (7)
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
