// "Computer use": how each vendor's own computer-use tool is declared, and how one of its calls
// becomes the actions the controller runs. No desktop, no model, no key.
import {
  anthropicComputerTool,
  describeComputerAction,
  geminiComputerUseTool,
  openaiComputerTool,
  parseAnthropicComputerAction,
  parseGeminiComputerCall,
  parseOpenAIComputerAction
} from "@omega/computer-use-provider";

export async function main() {
  const screen = { width: 1280, height: 800 };
  const lines = [
    `anthropic tool: ${JSON.stringify(anthropicComputerTool("computer_toolset_20260801", screen).tool.type)}`,
    `openai tool: ${JSON.stringify(openaiComputerTool("computer", screen))}`,
    `gemini tool: ${JSON.stringify(geminiComputerUseTool())}`
  ];
  const calls = [
    ["anthropic left_click [640, 400]", parseAnthropicComputerAction("left_click", { coordinate: [640, 400] }, screen)],
    ["openai keypress [CTRL, S]", parseOpenAIComputerAction({ type: "keypress", keys: ["CTRL", "S"] }, screen)],
    ["gemini click (500, 500)", parseGeminiComputerCall("click", { x: 500, y: 500 }, screen)], // (1)
    ["gemini type + press_enter", parseGeminiComputerCall("type", { text: "ls", press_enter: true }, screen)]
  ] as const;
  for (const [call, actions] of calls) lines.push(`${call} -> ${actions.map(describeComputerAction).join(", ")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
