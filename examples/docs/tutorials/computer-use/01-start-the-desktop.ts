// Step 1 of "Operate a desktop app with an agent": start the sandboxed desktop and look at it.
// Needs Docker and the desktop image: docker build -t omega-computer-use:local docker/computer-use
import { DockerDesktop, pngSize, type DockerDesktopOptions } from "@future-agi/omega-computer-use-provider";

export async function main(options: DockerDesktopOptions = {}) {
  const desktop = new DockerDesktop(options); // (1)
  try {
    await desktop.start(); // (2)
  } catch (error) {
    console.log(`no desktop: ${(error as Error).message}`); // (3)
    return undefined;
  }
  try {
    const shot = pngSize(await desktop.screenshot()); // (4)
    const devices = (await desktop.readFile("/proc/net/dev")).split("\n").slice(2);
    const networks = devices.map((line) => line.split(":")[0]!.trim()).filter(Boolean); // (5)
    const status = await desktop.readFile("/proc/self/status");
    const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1]; // (6)
    console.log(`screen: ${desktop.screen.width}x${desktop.screen.height}`);
    console.log(`screenshot: ${shot?.width}x${shot?.height} png`);
    console.log(`apps: ${desktop.apps.join(", ")}`);
    console.log(`network interfaces: ${networks.join(", ")}`);
    console.log(`runs as uid: ${uid}`);
    return { shot, networks, uid };
  } finally {
    await desktop.stop(); // (7)
  }
}

if (process.argv[1] === import.meta.filename) await main();
