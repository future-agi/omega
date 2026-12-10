// "Computer use": move a file into and out of the Docker desktop. Needs Docker and the desktop image.
import { DockerDesktop } from "@omega/computer-use-provider";

export async function main(desktop = new DockerDesktop()) {
  await desktop.start();
  const report = new TextEncoder().encode("quarterly numbers");
  await desktop.uploadFile?.("reports/q3.csv", report);
  const copy = await desktop.downloadFile?.("reports/q3.csv");
  console.log(copy?.size === report.length);
}

if (process.argv[1] === import.meta.filename) await main();
