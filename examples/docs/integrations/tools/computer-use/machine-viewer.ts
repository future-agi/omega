// "Computer use": the machine desktop's viewer. Needs Docker and the desktop image: sh docker/computer-use/build.sh.
import { createMachineDesktop } from "@omega/computer-use-provider";

export async function main(create = createMachineDesktop) {
  const { desktop, close } = await create();
  const viewer = await desktop.openViewer!();
  console.log(viewer.url); // open this address in a browser on this machine
  await viewer.close();
  await close();
}

if (process.argv[1] === import.meta.filename) await main();
