// omega serve on a root langgraph.json whose graph is a TypeScript file, as the LangGraph.js docs show it: no build step.
// Runs only when ROW13_SDK_PROJECT names a folder with the pinned @langchain/langgraph and @langchain/core installed.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { mintServeToken } from "@omega/agent-server";
import { describe, expect, it } from "vitest";
import { serveCommand } from "./serve-command.js";

const sdkProject = process.env.ROW13_SDK_PROJECT;
const ready = sdkProject !== undefined && existsSync(path.join(sdkProject, "node_modules/@langchain/langgraph"));
if (!ready) console.info("NOT_RUN: ROW13_SDK_PROJECT names no installed @langchain/langgraph project");

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

const STATE = `import { Annotation, MessagesAnnotation } from "@langchain/langgraph";
export const StateAnnotation = Annotation.Root({ ...MessagesAnnotation.spec, label: Annotation<string> });
`;
const GRAPH = `import { StateGraph, START, END } from "@langchain/langgraph";
import { AIMessage } from "@langchain/core/messages";
import { StateAnnotation } from "./state.js";

const callModel = async (state: typeof StateAnnotation.State): Promise<typeof StateAnnotation.Update> =>
  ({ messages: [new AIMessage(\`typescript answered \${state.messages.length}\`)] });
export const graph = new StateGraph(StateAnnotation).addNode("model", callModel).addEdge(START, "model").addEdge("model", END).compile();
`;

describe.skipIf(!ready)("omega serve with a TypeScript langgraph.json graph", () => {
  it.each([
    ["the stock starter layout (./src/agent/graph.ts importing ./state.js)", "./src/agent/graph.ts"],
    ["an .mts module", "./src/agent/graph.mts"]
  ])("serves %s as one entry that answers a run", { timeout: 120_000 }, async (_name, target) => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-serve-ts-")));
    mkdirSync(path.join(dir, "src/agent"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules/@langchain"), { recursive: true });
    for (const name of ["langgraph", "core"]) symlinkSync(realpathSync(path.join(sdkProject!, "node_modules/@langchain", name)), path.join(dir, "node_modules/@langchain", name), "dir");
    const extension = target.endsWith(".mts") ? "mts" : "ts";
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(path.join(dir, `src/agent/state.${extension}`), STATE);
    writeFileSync(path.join(dir, `src/agent/graph.${extension}`), GRAPH.replace("./state.js", extension === "mts" ? "./state.mjs" : "./state.js"));
    writeFileSync(path.join(dir, "langgraph.json"), JSON.stringify({ graphs: { agent: `${target}:graph` }, dependencies: ["."] }));
    const token = mintServeToken(), port = await freePort();
    const lines: string[] = [], errors: string[] = [];
    const previous = process.env.OMEGA_SERVE_TOKEN;
    process.env.OMEGA_SERVE_TOKEN = token;
    const stop = new AbortController();
    const running = serveCommand(["--project", dir, "--port", String(port), "--store", path.join(dir, "serve.sqlite")],
      { print: (line) => lines.push(line), printError: (line) => errors.push(line), stop: stop.signal });
    try {
      const base = `http://127.0.0.1:${port}`;
      for (let attempt = 0; attempt < 300 && !lines.some((line) => line.includes("URL")); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(errors.filter((line) => line.includes("langgraph.json was not loaded"))).toEqual([]);
      expect(lines.join("\n")).toContain("1 entry");
      let health = await fetch(`${base}/health`);
      for (let attempt = 0; attempt < 100 && health.status !== 200; attempt += 1) { await new Promise((resolve) => setTimeout(resolve, 100)); health = await fetch(`${base}/health`); }
      expect(health.status).toBe(200);
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const assistants = await (await fetch(`${base}/assistants/search`, { method: "POST", headers, body: "{}" })).json() as Array<{ assistant_id: string; graph_id: string }>;
      expect(assistants.map((assistant) => assistant.graph_id)).toEqual(["agent"]);
      const run = await fetch(`${base}/runs/wait`, { method: "POST", headers, body: JSON.stringify({ assistant_id: "agent", input: "hi" }) });
      expect(run.status).toBe(200);
      expect(JSON.stringify(await run.json())).toContain("typescript answered 1");
    } finally {
      stop.abort();
      await running;
      if (previous === undefined) delete process.env.OMEGA_SERVE_TOKEN; else process.env.OMEGA_SERVE_TOKEN = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
