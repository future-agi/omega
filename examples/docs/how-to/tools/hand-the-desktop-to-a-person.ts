// "Hand the desktop to a person": take the desktop away from an agent, show that its actions are
// refused while a person holds it, then hand it back and let the agent carry on. Keyless as shown:
// an in-memory desktop and scripted models stand in for the container and a vision model.
import type { JsonObject, ModelProvider } from "@omega/core";
import {
  createComputerUseAgent,
  formatComputerUseEvent,
  type ComputerUseAgent,
  type ComputerDesktop,
  type ComputerViewerEndpoint
} from "@omega/computer-use-provider";
import { scriptedModel } from "@omega/core/testing";
import { MemoryDesktop } from "./review-a-computer-session.ts";

const TASK = "Take a screenshot, then click the Sign in button.";

// Step 1: hand the desktop to a person.
export async function takeOver(agent: ComputerUseAgent) {
  const { viewer } = await agent.takeOver("a person signs in"); // (1)
  console.log(`taken over: ${agent.controller.takeoverActive}`);
  console.log(viewer ? `viewer: ${viewer.url ?? `vnc://${viewer.host}:${viewer.port}`}` : "viewer: none"); // (2)
}

// Step 2: while the person holds it, every action the agent asks for is refused.
export async function runWhileHeld(agent: ComputerUseAgent, model: ModelProvider) {
  const held = await agent.run(TASK, { providers: [model], maxTurns: 4 });
  for (const call of held.toolResults) {
    console.log(`${call.name}: ${call.ok ? "ran" : `refused (${call.error})`}`); // (1)
  }
  console.log(`answer: ${held.content}`);
}

// Step 3: hand it back; the agent's next run carries on.
export async function handBack(agent: ComputerUseAgent, model: ModelProvider) {
  await agent.handBack("signed in"); // (1)
  const after = await agent.run(TASK, { providers: [model], maxTurns: 4 });
  for (const call of after.toolResults) {
    console.log(`${call.name}: ${call.ok ? "ran" : `refused (${call.error})`}`); // (2)
  }
  console.log(`answer: ${after.content}`);
}

// Check that it works: all three steps on one desktop, then the record without its screenshots.
export async function main(
  desktop: ComputerDesktop = new ViewerDesktop(),
  models: readonly [ModelProvider, ModelProvider] = [
    scriptedClicker("I cannot see the screen: a person has it."),
    scriptedClicker("I clicked Sign in.")
  ]
) {
  const agent = createComputerUseAgent({ model: models[0].id, desktop, settleMs: 0 });
  try {
    await takeOver(agent); // starts the desktop itself: no agent.start() needed
    await runWhileHeld(agent, models[0]);
    await handBack(agent, models[1]);
  } finally {
    await agent.close();
  }
  const events = agent.record.events().filter((event) => event.kind !== "screenshot");
  for (const event of events) console.log(formatComputerUseEvent(event));
  return agent.record.events();
}

// The keyless stand-ins. With Docker and a vision model, leave `desktop` out of
// createComputerUseAgent (it starts a DockerDesktop, whose take-over opens a real VNC endpoint),
// drop `settleMs: 0` and pass your model.
const call = (id: string, name: string, args: JsonObject = {}) => ({
  toolCalls: [{ id, name, arguments: args }]
});

/** A model that looks at the screen, clicks once and reports what happened. */
export function scriptedClicker(answer: string) {
  return scriptedModel({
    id: "scripted-vision",
    supports: ["text", "image"],
    toolResultMedia: ["image"],
    turns: [
      call("c1", "computer_screenshot"),
      call("c2", "computer_click", { x: 640, y: 400 }),
      answer
    ]
  });
}

/** The in-memory desktop, with a stand-in for the loopback VNC endpoint a take-over opens. */
export class ViewerDesktop extends MemoryDesktop {
  viewersOpen = 0;
  screenshotsTaken = 0;
  override async screenshot(...args: Parameters<MemoryDesktop["screenshot"]>) {
    this.screenshotsTaken += 1;
    return super.screenshot(...args);
  }
  async openViewer(): Promise<ComputerViewerEndpoint> {
    this.viewersOpen += 1;
    return {
      protocol: "vnc",
      host: "127.0.0.1",
      port: 5901,
      password: "example-only",
      close: async () => { this.viewersOpen -= 1; }
    };
  }
}

if (process.argv[1] === import.meta.filename) await main();
