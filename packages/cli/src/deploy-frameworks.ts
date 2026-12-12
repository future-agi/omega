import type { DeployCommandIo } from "./deploy-command.js";

import { omegaDocsUrl } from "./docs-urls.js";

export const DEPLOY_PROJECT_GUIDANCE = `Configure bridge.command in omega.studio.json per ${omegaDocsUrl("deploy/any-language")}, or run omega init for a native project.`;
const USAGE = "omega deploy frameworks [--help|-h]";
const CATALOGUE = [
  "Implemented Python SDK adapters (shipped capabilities, not project detection):",
  "  autogen-agentchat | implemented | serializable AssistantAgent; caller-mediated save; message stream; no interrupts",
  "  claude-agent-sdk | implemented | ClaudeSDKClient; native sessions; text messages; no caller-selected sessions or interrupts",
  "  google-adk | implemented | root BaseAgent; native SQLite sessions; message/update streams; no interrupts",
  "  langgraph | implemented | CompiledStateGraph without configured checkpointer; native SQLite checkpoints; message/update streams; no interrupts",
  "  openai-agents | implemented | Agent; native SQLite sessions; message/update streams; no interrupts/tool approvals",
  "  pydantic-ai | implemented | Agent; caller-mediated save; final-only (no streams); no interrupts",
  "  strands-agents | implemented | Agent (no external state managers/storage or stateful models); native snapshots; message stream; no interrupts",
  "",
  "Explicit Python synchronous callable: module:export; replay state (not an SDK adapter or automatic discovery).",
  "",
  "Implemented Node adapters (a root langgraph.json selects the graph):",
  "  langgraph-js | implemented | CompiledStateGraph selected by langgraph.json (.js, .mjs, .ts, .mts, .cts) without a configured checkpointer; native thread checkpoints managed by the Node bridge; object input passed to the graph; final channel values as output; message stream; no interrupts",
  "",
  "Catalogue only: does not inspect project files or dependencies, import/execute project code, read environment values, or contact Docker/network."
].join("\n");

export function deployFrameworksCommand(args: readonly string[], io: Pick<DeployCommandIo, "print" | "printError">): number {
  if (args.length > 1 || (args[0] !== undefined && args[0] !== "--help" && args[0] !== "-h")) {
    io.printError(`omega deploy frameworks accepts only --help or -h. Usage: ${USAGE}`);
    return 2;
  }
  io.print(`${USAGE}\n\n${CATALOGUE}\n\n${DEPLOY_PROJECT_GUIDANCE}`);
  return 0;
}
