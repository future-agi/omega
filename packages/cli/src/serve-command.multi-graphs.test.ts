// omega serve on a root langgraph.json with several JavaScript graphs: each graph is an entry and an assistant, a broken graph
// does not hide the others. Runs only when ROW13_SDK_PROJECT names a folder with the pinned @langchain/langgraph and @langchain/core.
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
const graph = (label: string) => `import { StateGraph, START, END, MessagesAnnotation } from "@langchain/langgraph";
import { AIMessage } from "@langchain/core/messages";
const build = (text: string) => new StateGraph(MessagesAnnotation)
  .addNode("model", async () => ({ messages: [new AIMessage(text)] })).addEdge(START, "model").addEdge("model", END).compile();
export const graph = build("${label} answered");
export const other = build("${label} other answered");
`;

async function serve(graphs: Record<string, string>, files: Record<string, string>, run: (base: string, headers: Record<string, string>, lines: string[], errors: string[]) => Promise<void>): Promise<void> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-serve-multi-")));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "node_modules/@langchain"), { recursive: true });
  for (const name of ["langgraph", "core"]) symlinkSync(realpathSync(path.join(sdkProject!, "node_modules/@langchain", name)), path.join(dir, "node_modules/@langchain", name), "dir");
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text);
  writeFileSync(path.join(dir, "langgraph.json"), JSON.stringify({ graphs, dependencies: ["."] }));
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
    let health = await fetch(`${base}/health`);
    for (let attempt = 0; attempt < 100 && health.status === 503 && (await health.clone().json() as { status: string }).status === "starting"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      health = await fetch(`${base}/health`);
    }
    await run(base, { authorization: `Bearer ${token}`, "content-type": "application/json" }, lines, errors);
  } finally {
    stop.abort();
    await running;
    if (previous === undefined) delete process.env.OMEGA_SERVE_TOKEN; else process.env.OMEGA_SERVE_TOKEN = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}
async function answer(base: string, headers: Record<string, string>, assistant: string): Promise<string> {
  const run = await fetch(`${base}/runs/wait`, { method: "POST", headers, body: JSON.stringify({ assistant_id: assistant, input: "hi" }) });
  expect(run.status, `a run on ${assistant}`).toBe(200);
  return JSON.stringify(await run.json());
}

describe.skipIf(!ready)("omega serve with several graphs in one langgraph.json", () => {
  it.each([
    ["two modules", { one: "./src/one.ts:graph", two: "./src/two.mts:graph" }, { "src/one.ts": graph("one"), "src/two.mts": graph("two") }, ["one answered", "two answered"]],
    ["two exports of one module", { one: "./src/one.ts:graph", two: "./src/one.ts:other" }, { "src/one.ts": graph("one") }, ["one answered", "one other answered"]]
  ])("serves %s as two entries and two assistants that each answer a run", { timeout: 120_000 }, async (_name, graphs, files, answers) => {
    await serve(graphs, files, async (base, headers, lines, errors) => {
      expect(lines.join("\n")).toContain("2 entries");
      expect(errors.filter((line) => line.includes("was not loaded"))).toEqual([]);
      expect((await fetch(`${base}/health`)).status).toBe(200);
      const assistants = await (await fetch(`${base}/assistants/search`, { method: "POST", headers, body: "{}" })).json() as Array<{ assistant_id: string; graph_id: string }>;
      expect(assistants.map((assistant) => assistant.graph_id).sort()).toEqual(["one", "two"]);
      expect(assistants.map((assistant) => assistant.assistant_id).sort()).toEqual(["one", "two"]);
      expect(await answer(base, headers, "one")).toContain(answers[0]);
      expect(await answer(base, headers, "two")).toContain(answers[1]);
    });
  });

  it("opens the good graph when the other cannot run, and says why it did not load", { timeout: 120_000 }, async () => {
    await serve({ good: "./src/good.ts:graph", broken: "./src/broken.ts:graph", loose: "./src/good.ts" }, { "src/good.ts": graph("good"), "src/broken.ts": "export const graph = ;\n" }, async (base, headers, lines) => {
      expect(lines.join("\n")).toContain("3 entries (broken, loose, good; 2 with a load error)");
      expect(lines.join("\n")).toContain("! broken: ./src/broken.ts:1 does not compile as TypeScript. Fix: correct line 1 of ./src/broken.ts and save the file.");
      expect(lines.join("\n")).toContain("! loose: LangGraph execution requires an explicit public export.");
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      expect((await health.json() as { entryDiagnostics: unknown }).entryDiagnostics).toEqual([{ id: "broken", code: "invalid_entry" }, { id: "loose", code: "invalid_entry" }]);
      const assistants = await (await fetch(`${base}/assistants/search`, { method: "POST", headers, body: "{}" })).json() as Array<{ graph_id: string }>;
      // As for any native entry that failed to load, the wire still lists it; only the good one answers.
      expect(assistants.map((assistant) => assistant.graph_id).sort()).toEqual(["broken", "good", "loose"]);
      expect(await answer(base, headers, "good")).toContain("good answered");
    });
  });

  it("a graph that throws while loading leaves the others running", { timeout: 120_000 }, async () => {
    await serve({ good: "./src/good.ts:graph", thrower: "./src/thrower.ts:graph" }, { "src/good.ts": graph("good"), "src/thrower.ts": "throw new Error('boom at load');\nexport const graph = {};\n" }, async (base, headers, lines) => {
      expect((await fetch(`${base}/health`)).status).toBe(200);
      expect(await answer(base, headers, "good")).toContain("good answered");
      expect(lines.join("\n")).toMatch(/! thrower:/);
      expect(lines.join("\n")).not.toContain("boom at load");
    });
  });
});
