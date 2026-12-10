// "Computer use": how the policy decides each action before it runs, with no desktop and no model.
import {
  ComputerActionError,
  decideComputerAction,
  describeComputerAction,
  parseComputerAction,
  type ComputerAction,
  type ComputerUsePolicy
} from "@omega/computer-use-provider";

export async function main() {
  const policy: ComputerUsePolicy = {
    allowedApps: ["editor"], // (1)
    approvalThreshold: "medium", // (2)
    deniedActions: ["drag"], // (3)
    risk: { scroll: "medium" } // (4)
  };
  const desktopApps = ["terminal", "editor", "calculator", "clock"];
  const actions: ComputerAction[] = [
    { type: "screenshot" },
    { type: "wait", ms: 500 },
    { type: "scroll", x: 640, y: 400, direction: "down", amount: 3 },
    { type: "click", x: 640, y: 400, button: "left", clicks: 1 },
    { type: "drag", from: { x: 10, y: 10 }, to: { x: 300, y: 300 }, button: "left" },
    { type: "open_app", app: "terminal" }
  ];
  const lines: string[] = [];
  for (const action of actions) {
    const decision = decideComputerAction({ action, policy, desktopApps, takeoverActive: false });
    lines.push(`${describeComputerAction(action)}: ${decision.verdict} (${decision.reason})`);
  }
  const during = decideComputerAction({ action: actions[0]!, policy, desktopApps, takeoverActive: true });
  lines.push(`screenshot during a take-over: ${during.verdict} (${during.reason})`); // (5)
  try {
    parseComputerAction({ type: "click", x: 1400, y: 10 }, { width: 1280, height: 800 }); // (6)
  } catch (error) {
    if (!(error instanceof ComputerActionError)) throw error;
    lines.push(`click 1400,10: ${error.message}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
