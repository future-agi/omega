// Step 3 of "Operate a desktop app with an agent": only the editor may open, and a person approves
// every click, keystroke and app the agent asks for. A refusal is recorded and the agent is told why.
import { createInterface } from "node:readline/promises";
import type { ModelProvider } from "@future-agi/omega-core";
import {
  createComputerUseAgent,
  DEFAULT_COMPUTER_USE_APPS,
  describeComputerActionInFull,
  formatComputerUseEvent,
  type ComputerActionApprovalRequest,
  type ComputerActionApprover
} from "@future-agi/omega-computer-use-provider";
import { providerFromCommandLine } from "./model.ts";
import { NOTE, TASK } from "./02-operate-an-app.ts";

/** The question: the whole text a type action sends, with a newline shown as \n. */
export const questionFor = (request: ComputerActionApprovalRequest) =>
  `${describeComputerActionInFull(request.action)} (${request.risk})? [y/N] `;

/** Asks on the terminal: y approves the action, anything else refuses it. */
export const askOnTheTerminal: ComputerActionApprover = async (request) => {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question(questionFor(request));
  terminal.close();
  return answer.trim().toLowerCase() === "y";
};

export async function main(
  model: ModelProvider = providerFromCommandLine(),
  person: ComputerActionApprover = askOnTheTerminal,
  name?: string
) {
  const apps = { ...DEFAULT_COMPUTER_USE_APPS, editor: ["xedit", NOTE] }; // (1)
  const agent = createComputerUseAgent({
    model: model.id,
    desktop: { apps, ...(name ? { name } : {}) },
    policy: {
      allowedApps: ["editor"], // (2)
      approvalThreshold: "medium", // (3)
      approve: person // (4)
    }
  });
  try {
    const task = `${TASK} Also open the terminal.`;
    const result = await agent.run(task, { providers: [model], maxTurns: 12 });
    for (const event of agent.record.events()) {
      if (event.kind !== "screenshot") console.log(formatComputerUseEvent(event)); // (5)
    }
    console.log(`answer: ${result.content}`);
    const saved = await agent.controller.desktop.readFile(NOTE).catch(() => undefined);
    console.log(`note.txt: ${saved === undefined ? "not saved" : JSON.stringify(saved)}`);
    return { result, saved };
  } finally {
    await agent.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
