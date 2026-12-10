// "Review a computer session": run an agent on a desktop, then read its numbered session record
// back as a timeline: each action, the verdict on it, and the screenshot it left. Keyless as shown:
// an in-memory desktop and a scripted model stand in for the container and a vision model.
import type { JsonObject, ModelProvider } from "@omega/core";
import {
  createComputerUseAgent,
  describeComputerAction,
  formatComputerUseEvent,
  type ComputerAction,
  type ComputerDesktop,
  type ComputerUseEvent
} from "@omega/computer-use-provider";
import { scriptedModel } from "@omega/core/testing";
import { createHash } from "node:crypto";

// Step 1: run the agent, and keep its record.
export async function runSession(model: ModelProvider, desktop: ComputerDesktop) {
  const agent = createComputerUseAgent({
    model: model.id,
    desktop, // (1)
    settleMs: 0,
    policy: {
      approvalThreshold: "medium",
      approve: ({ action }) =>
        action.type === "key" ? { approved: false, reason: "a person saves" } : true // (2)
    }
  });
  try {
    const task = "Open the editor, type a note and save it.";
    const result = await agent.run(task, { providers: [model], maxTurns: 8 });
    return { result, record: agent.record }; // (3)
  } finally {
    await agent.close();
  }
}

// Step 2: turn each event into a line of the timeline.
export function timelineLine(event: ComputerUseEvent): string {
  const n = `#${event.seq}`;
  const what = event.action === undefined ? "" : describeComputerAction(event.action);
  switch (event.kind) {
    case "action":
      return `${n} ran     ${what} [${event.risk}] -> ${event.activeWindow ?? "?"}`; // (1)
    case "action.refused":
      return `${n} refused ${what} [${event.risk}]: ${event.detail}`;
    case "action.failed":
      return `${n} failed  ${what} [${event.risk}]: ${event.detail}`;
    case "screenshot": {
      const { id, width, height, sha256 } = event.screenshot!; // (2)
      return `${n} shot    ${id} ${width}x${height} sha256 ${sha256.slice(0, 12)}`;
    }
    default:
      return `${n} ${event.kind}${event.detail === undefined ? "" : ` (${event.detail})`}`; // (3)
  }
}

// Step 3: print the timeline, and check each screenshot against its reference.
export async function main(model: ModelProvider = scriptedEditor(), desktop = new MemoryDesktop()) {
  const { result, record } = await runSession(model, desktop);
  const events = record.events(); // (1)
  const lines = events.map(timelineLine);
  const shots = events.filter((e) => e.kind === "screenshot");
  let matching = 0;
  for (const event of shots) {
    const png = await record.screenshot(event.screenshot!.id); // (2)
    const sha = png && createHash("sha256").update(png).digest("hex");
    if (sha === event.screenshot!.sha256) matching += 1;
  }
  lines.push(`screenshots that match their reference: ${matching} of ${shots.length}`);
  const refused = events.find((e) => e.kind === "action.refused");
  if (refused) lines.push(`as one log line: ${formatComputerUseEvent(refused)}`); // (3)
  lines.push(`answer: ${result.content}`);
  for (const line of lines) console.log(line);
  return { lines, events };
}

// The keyless stand-ins. With Docker and a vision model, leave `desktop` out of
// createComputerUseAgent (it starts a DockerDesktop), drop `settleMs: 0` (a real screen needs the
// default delay to redraw before each screenshot) and pass your model; nothing else changes.
const call = (id: string, name: string, args: JsonObject = {}) => ({
  toolCalls: [{ id, name, arguments: args }]
});

/** A model that sees each screenshot and replays one run: open the editor, type, try to save. */
export function scriptedEditor() {
  return scriptedModel({
    id: "scripted-vision",
    supports: ["text", "image"],
    toolResultMedia: ["image"],
    turns: [
      call("c1", "computer_screenshot"),
      call("c2", "computer_open_app", { app: "editor" }),
      call("c3", "computer_click", { x: 300, y: 300 }),
      call("c4", "computer_type", { text: "Buy milk" }),
      call("c5", "computer_key", { keys: "ctrl+s" }),
      "I typed the note. Saving with ctrl+s was refused, so it is not saved."
    ]
  });
}

/** A PNG header for a 1280x800 screen, then one byte that changes with each action. */
export const frame = (n: number) =>
  Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    0, 0, 5, 0, 0, 0, 3, 0x20, 8, 2, 0, 0, 0, n & 0xff
  ]);

type InputAction = Exclude<ComputerAction, { readonly type: "screenshot" }>;

/** A desktop that lives in memory: it keeps the actions it ran and the focused window. */
export class MemoryDesktop implements ComputerDesktop {
  readonly screen = { width: 1280, height: 800 };
  readonly apps = ["editor", "terminal"];
  readonly performed: InputAction[] = [];
  private running = false;
  private focused: string | undefined;
  async start() { this.running = true; }
  isRunning() { return this.running; }
  async screenshot() { return frame(this.performed.length); }
  async perform(action: InputAction) {
    this.performed.push(action);
    if (action.type === "open_app") this.focused = action.app === "editor" ? "xedit" : "xterm";
  }
  async activeWindowTitle() { return this.focused; }
  async windowTitles() { return this.focused === undefined ? [] : [this.focused]; }
  async readFile() { return ""; }
  async writeFile() {}
  async stop() { this.running = false; }
}

if (process.argv[1] === import.meta.filename) await main();
