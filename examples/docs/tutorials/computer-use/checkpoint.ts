// The command behind the Checkpoint blocks of "Operate a desktop app with an agent".
// `checkpoint.ts <step>` runs that step's file against the real desktop container, with a scripted
// model in place of a vision model (no key): the model is the only thing scripted. From the repo root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 2
import { randomBytes } from "node:crypto";
import type { JsonObject } from "@future-agi/omega-core";
import { scriptedModel, type ScriptedTurn } from "@future-agi/omega-core/testing";
import { describeComputerAction, type ComputerActionApprover } from "@future-agi/omega-computer-use-provider";
import { main as step1 } from "./01-start-the-desktop.ts";
import { main as step2 } from "./02-operate-an-app.ts";
import { main as step3 } from "./03-approve-each-action.ts";

let calls = 0;
const call = (name: string, args: JsonObject): ScriptedTurn => ({
  toolCalls: [{ id: `call-${(calls += 1)}`, name, arguments: args }]
});

/** The calls a vision model makes for step 2's task: look, open the editor, type, click Save. */
export const STEP2_TURNS: readonly ScriptedTurn[] = [
  call("computer_screenshot", {}),
  call("computer_open_app", { app: "editor" }),
  call("computer_wait", { ms: 1500 }),
  call("computer_click", { x: 300, y: 300 }),
  call("computer_type", { text: "Hello from Omega" }),
  call("computer_click", { x: 57, y: 32 }),
  "I opened the editor, typed 'Hello from Omega' and clicked Save."
];

/** Step 3: the same, after trying the terminal the policy does not allow. */
export const STEP3_TURNS: readonly ScriptedTurn[] = [
  call("computer_open_app", { app: "terminal" }),
  ...STEP2_TURNS.slice(1, -1),
  "I typed the note, but a person refused the click on Save, and the terminal is not allowed."
];

/** A person who answers from a script, and says what they were asked. */
export function scriptedPerson(answers: readonly boolean[]): ComputerActionApprover & { asked: string[] } {
  const asked: string[] = [];
  const person: ComputerActionApprover = (request) => {
    const approved = answers[asked.length] ?? false;
    asked.push(describeComputerAction(request.action));
    console.log(`asked a person: ${describeComputerAction(request.action)} (${request.risk}): ${approved ? "yes" : "no"}`);
    return approved;
  };
  return Object.assign(person, { asked });
}

const vision = (turns: readonly ScriptedTurn[]) =>
  scriptedModel({ supports: ["text", "image"], toolResultMedia: ["image"], turns });

const prefix = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-tutorial";
export const containerName = (step: string) => `${prefix}-${step}-${randomBytes(3).toString("hex")}`;

export async function main(step = process.argv[2] ?? "1") {
  switch (step) {
    case "1":
      return step1({ name: containerName("1") });
    case "2":
      return step2(vision(STEP2_TURNS), containerName("2"));
    case "3":
      return step3(vision(STEP3_TURNS), scriptedPerson([true, true, true, false]), containerName("3"));
    default:
      throw new Error(`No tutorial step ${step}; the steps are 1, 2, 3.`);
  }
}

if (process.argv[1] === import.meta.filename) await main();
