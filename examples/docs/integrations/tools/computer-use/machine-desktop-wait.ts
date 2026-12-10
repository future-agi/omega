// "Computer use": wait for what the screen shows after an action, not for a fixed time. Needs Docker and the desktop image: sh docker/computer-use/build.sh. If running the example fails, error.reason names the cause; the reason table in the docs section "A desktop over the machine-exec provider" (computer-use page) says what each one means.
import { createMachineDesktop } from "@omega/computer-use-provider";

export async function main(image = "omega-computer-use:local") {
  const { desktop, close } = await createMachineDesktop({ image });
  try {
    await desktop.perform({ type: "open_app", app: "terminal" });
    await desktop.waitForWindow("Terminal", { timeoutMs: 10_000 }); // (1)
    await desktop.perform({ type: "type", text: "echo walk-ok" });
    await desktop.perform({ type: "key", keys: "Return" });
    const still = await desktop.waitForStill({ timeoutMs: 5000, stableMs: 300 }); // (2)
    const png = await desktop.screenshot();
    return { settledAfterMs: Math.round(still.waitedMs), screenshotBytes: png.length };
  } finally {
    const { closed } = await close(); // (3)
    console.log(closed ? "desktop closed" : "desktop close did not finish; check for leftovers");
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
