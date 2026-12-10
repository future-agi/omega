// "Computer use": one typed error, one reason, for every refusal of a machine desktop. Needs Docker and the desktop image: sh docker/computer-use/build.sh
import { ComputerDesktopError, createMachineDesktop } from "@omega/computer-use-provider";

export async function main(image = "omega-computer-use:local") {
  try {
    const { desktop, nonce, close } = await createMachineDesktop({ image });
    try {
      return { started: true as const, screen: desktop.screen, nonce };
    } finally {
      await close();
    }
  } catch (error) {
    if (error instanceof ComputerDesktopError) return { started: false as const, reason: error.reason }; // (1)
    throw error; // (2)
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
