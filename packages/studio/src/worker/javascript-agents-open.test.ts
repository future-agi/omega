// What omega dev prints about the JavaScript agents beside Python ones works as it is printed: a real worker with the real Python and Node
// runtimes opens them. The agent packages are small stand-ins with the exports that the runtime's adapters read.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { javaScriptAgentsLine } from "../project/javascript-agents.js";
import { StudioWorkerHost } from "./host.js";

const sdk = (name: string, exports: object) =>
  JSON.stringify({
    name,
    version: "1.0.0",
    type: "module",
    exports: { ...exports, "./package.json": "./package.json" },
  });
const entry = (file: string) => ({ import: { default: file } });
const FILES: Readonly<Record<string, string>> = {
  "node_modules/ai/package.json": sdk("ai", { ".": "./index.js" }),
  "node_modules/ai/index.js": "export class ToolLoopAgent { generate() {} stream() {} }\n",
  "node_modules/@mastra/core/package.json": sdk("@mastra/core", { "./agent": entry("./agent.js") }),
  "node_modules/@mastra/core/agent.js": "export class Agent { generate() {} stream() {} }\n",
  "node_modules/@langchain/langgraph/package.json": sdk("@langchain/langgraph", {
    ".": entry("./index.js"),
  }),
  "node_modules/@langchain/langgraph/index.js":
    "export class CompiledStateGraph {}\nexport class StateGraph { compile() { return new CompiledStateGraph(); } }\nexport class MemorySaver {}\nexport const isInterrupted = () => false;\n",
  "node_modules/@langchain/core/package.json": sdk("@langchain/core", {
    "./messages": entry("./messages.js"),
  }),
  "node_modules/@langchain/core/messages.js":
    "export class HumanMessage {}\nexport class AIMessage {}\nexport class AIMessageChunk {}\n",
  "src/clerk.ts":
    'import { ToolLoopAgent } from "ai";\nexport const clerk: ToolLoopAgent = new ToolLoopAgent();\n',
  "src/desk.mjs":
    'import { Agent } from "@mastra/core/agent";\nexport const desk = new Agent({ name: "desk" });\n',
  "src/graph.mjs":
    'import { StateGraph } from "@langchain/langgraph";\nconst built = new StateGraph();\nexport const graph = built.compile();\n',
  "bot.mjs":
    'import { writeFileSync } from "node:fs";\nimport { ToolLoopAgent } from "ai";\nexport const bot = new ToolLoopAgent();\nwriteFileSync("bot.ran", "");\n',
  "agents/__init__.py":
    "class Agent:\n    def __init__(self, name, model):\n        self.name, self.model = name, model\n",
  "refunds.py": 'from agents import Agent\n\nrefunds = Agent("Refunds", "example/model")\n',
};
const python = spawnSync("python3", ["--version"]).status === 0;

it.skipIf(!python)(
  "the agents that the printed line names open beside a Python agent",
  async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-named-agents-")));
    try {
      const manifest = `"name": "desk", "type": "module", "dependencies": { "ai": "1", "@mastra/core": "1", "@langchain/langgraph": "1" }`;
      for (const [file, text] of Object.entries({ ...FILES, "package.json": `{ ${manifest} }` })) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), text);
      }
      const line = javaScriptAgentsLine(root)!;
      writeFileSync(
        path.join(root, "package.json"),
        `{ ${manifest}, ${line.slice(line.indexOf('"omega"'))} }`,
      );
      const host = await StudioWorkerHost.start({
        target: { kind: "project", path: root },
        root,
        env: {
          PATH: process.env.PATH!,
          HOME: root,
          TMPDIR: root,
          LANG: "C",
          OMEGA_HOME: root,
          OMEGA_FI_TRACING: "off",
        },
        workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
        typescript: { loader: "none", execArgv: [] },
      });
      const seen = host.project.entries.map(({ id, body, loadError }) => ({
        id,
        open: body !== undefined,
        loadError,
      }));
      await host.close();
      expect(seen.sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual(
        ["refunds.refunds", "src.clerk.clerk", "src.desk.desk", "src.graph.graph"].map((id) => ({
          id,
          open: true,
          loadError: undefined,
        })),
      );
      expect(existsSync(path.join(root, "bot.ran"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);
