// Step 2 of "Operate a desktop app with an agent": an agent opens the editor, types a note and
// saves it. The note is read back from the desktop, not taken from what the agent says.
import type { ModelProvider } from "@future-agi/omega-core";
import { createComputerUseAgent, formatComputerUseEvent } from "@future-agi/omega-computer-use-provider";
import { providerFromCommandLine } from "./model.ts";

export const NOTE = "/home/omega/note.txt";
export const TASK = "Open the editor, write 'Hello from Omega' in it and click Save.";

export async function main(model: ModelProvider = providerFromCommandLine(), name?: string) {
  const agent = createComputerUseAgent({
    model: model.id, // (1)
    desktop: { apps: { editor: ["xedit", NOTE] }, ...(name ? { name } : {}) } // (2)
  });
  try {
    const result = await agent.run(TASK, { providers: [model], maxTurns: 12 }); // (3)
    const events = agent.record.events(); // (4)
    for (const event of events) {
      if (event.kind !== "screenshot") console.log(formatComputerUseEvent(event));
    }
    const shots = events.filter((event) => event.kind === "screenshot").length;
    console.log(`screenshots the model saw: ${shots}`);
    console.log(`answer: ${result.content}`);
    const saved = await agent.controller.desktop.readFile(NOTE).catch(() => undefined); // (5)
    console.log(`note.txt: ${saved === undefined ? "not saved" : JSON.stringify(saved)}`);
    return { result, events, saved };
  } finally {
    await agent.close(); // (6)
  }
}

if (process.argv[1] === import.meta.filename) await main();
