// "Computer use": a desktop in one machine container. Needs Docker and the desktop image: sh docker/computer-use/build.sh. If running the example fails, error.reason names the cause; the reason table in the docs section "A desktop over the machine-exec provider" (computer-use page) says what each one means.
import { createMachineDesktop } from "@omega/computer-use-provider";

export async function main(image = "omega-computer-use:local") {
  const { desktop, nonce, close } = await createMachineDesktop({ image }); // (1)
  try {
    const png = await desktop.screenshot(); // (2)
    return { started: true as const, screen: desktop.screen, screenshotBytes: png.length, nonce };
  } finally {
    const result = await close(); // (3)
    console.log(result.closed
      ? `Desktop closed: stopped the desktop, removed the workspace and the machine ${result.machine ?? nonce}.`
      : `Desktop closed with leftovers (${JSON.stringify(result.removed)}): list them by the nonce ${nonce}.`);
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
