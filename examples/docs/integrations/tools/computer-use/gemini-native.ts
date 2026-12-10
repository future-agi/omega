// "Computer use": Gemini's own computer-use tool on Vertex AI operates the real desktop. Needs Docker,
// the desktop image and a Vertex AI service-account key (OMEGA_VERTEX_CREDS).
import { readFileSync } from "node:fs";
import {
  ComputerUseController,
  DockerDesktop,
  formatComputerUseEvent,
  runGeminiComputerUse,
  vertexGeminiGenerateContentUrl,
  vertexHeaders
} from "@omega/computer-use-provider";

export async function main(name?: string) {
  const key = JSON.parse(readFileSync(process.env.OMEGA_VERTEX_CREDS!, "utf8"));
  const desktop = new DockerDesktop(name ? { name } : {});
  const controller = new ComputerUseController({ desktop }); // (1)
  try {
    await controller.perform({ type: "open_app", app: "terminal" }, { tool: "setup" }); // (2)
    await controller.perform({ type: "wait", ms: 1500 }, { tool: "setup" });
    const result = await runGeminiComputerUse({
      controller,
      url: vertexGeminiGenerateContentUrl({ project: key.project_id, model: "gemini-3.5-flash" }), // (3)
      headers: vertexHeaders(key),
      task: "Click inside the terminal, type `echo hi > /home/omega/hi.txt` and press Enter."
    });
    for (const event of controller.record.events()) {
      if (event.kind === "action") console.log(formatComputerUseEvent(event)); // (4)
    }
    console.log(`model calls: ${result.turns}, finished: ${result.finished}`);
    const written = await desktop.readFile("/home/omega/hi.txt").catch(() => "");
    console.log(`hi.txt: ${JSON.stringify(written.trim())}`);
    return { result, written };
  } finally {
    await controller.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main();
