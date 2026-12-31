// Beside Python agents no JavaScript starts but the agents that package.json names: a web page, a bot or a script that lies there is not started, not
// even once to look into it. What looks like an agent is said, with the text to write.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { javaScriptAgents, javaScriptAgentsLine } from "./javascript-agents.js";
import { discoverStudioProject } from "./manifest.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(files: Readonly<Record<string, string>>, manifest: object = {}): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-javascript-agents-")));
  roots.push(root);
  const all = {
    "agent.py": "raise RuntimeError('not imported')\n",
    "package.json": JSON.stringify({
      dependencies: { ai: "7", "@langchain/langgraph": "1", "@mastra/core": "1" },
      ...manifest,
    }),
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}
const languages = (root: string) => discoverStudioProject(root).bridges?.map(({ id }) => id);
const agent =
  'import { ToolLoopAgent } from "ai";\nexport const agent = new ToolLoopAgent({ model });\n';

/** What lies beside Python agents in real projects. Each of them does something when it is started. */
const OTHERS: Readonly<Record<string, string>> = {
  "server/bun.ts": `${agent}Bun.serve({ port: 3000, fetch: (request) => agent.generate(request) });\n`,
  "server/hono.ts": `import { serve } from "@hono/node-server";\n${agent}serve({ fetch: app.fetch, port: 3000 });\n`,
  "server/express.mjs": `import express from "express";\n${agent}export const app = express();\napp.listen(3000);\n`,
  "server/http.mjs": `import { createServer } from "node:http";\n${agent}createServer(answer).listen(3000);\n`,
  "server/fastify.ts": `import Fastify from "fastify";\n${agent}await Fastify().listen({ port: 3000 });\n`,
  "server/websocket.mjs": `import { WebSocketServer } from "ws";\n${agent}new WebSocketServer({ port: 3001 });\n`,
  "server/deno.ts": `${agent}Deno.serve((request) => agent.generate(request));\n`,
  "bots/slack.ts": `import { App } from "@slack/bolt";\n${agent}const app = new App({ token });\nawait app.start();\n`,
  "bots/discord.mjs": `import { Client } from "discord.js";\n${agent}const client = new Client({ intents });\nclient.login(token);\n`,
  "bots/telegram.mjs": `import { Telegraf } from "telegraf";\n${agent}new Telegraf(token).launch();\n`,
  "bots/whatsapp.mjs": `import twilio from "twilio";\n${agent}twilio().messages.create({ to, body });\n`,
  "jobs/nightly.ts": `import cron from "node-cron";\n${agent}cron.schedule("0 3 * * *", () => agent.generate({ prompt }));\n`,
  "jobs/every-minute.mjs": `${agent}setInterval(() => agent.generate({ prompt }), 60_000);\n`,
  "jobs/worker.ts": `import { Worker } from "bullmq";\n${agent}new Worker("mails", (job) => agent.generate(job.data));\n`,
  "scripts/main.mjs": `${agent}async function main() { console.log(await agent.generate({ prompt: "hi" })); }\nmain();\n`,
  "scripts/seed.mjs":
    'import { embedMany } from "ai";\nexport const count = await fill(await embedMany({ model, values }));\n',
  "scripts/migrate.ts": `import pg from "pg";\n${agent}await new pg.Client().query("ALTER TABLE orders ADD note text");\n`,
  "scripts/evaluate.mjs": `${agent}for (const question of questions) await agent.generate({ prompt: question });\n`,
  "scripts/clean.mjs": `import { rm } from "node:fs/promises";\n${agent}await rm("data", { recursive: true });\n`,
  "scripts/mail.mjs": `import nodemailer from "nodemailer";\n${agent}await nodemailer.createTransport(settings).sendMail(await agent.generate({ prompt }));\n`,
  "netlify/functions/chat.mts": `${agent}export default async (request) => agent.generate(request);\nexport const config = { path: "/chat" };\n`,
  "app/api/chat/route.ts": `${agent}export async function POST(request) { return agent.stream(request); }\n`,
  "pages/api/chat.ts": `${agent}export default async function handler(request, response) { response.json(await agent.generate(request)); }\n`,
  "src/routes/chat/+server.ts": `${agent}export const POST = (event) => agent.stream(event);\n`,
  "lambda/handler.mjs": `${agent}export const handler = async (event) => agent.generate(event);\n`,
  "next.config.mjs": `${agent}export default { output: "standalone" };\n`,
};

describe("JavaScript beside Python agents", () => {
  it.each(Object.entries(OTHERS))("%s is not started", (file, text) => {
    const root = project({ [file]: text });
    expect(languages(root)).toEqual(["python-discovery"]);
    // An empty list says that there is none, and nothing is said then.
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ dependencies: { ai: "7" }, omega: { agents: [] } }),
    );
    expect(languages(root)).toEqual(["python-discovery"]);
    expect(javaScriptAgentsLine(root)).toBeUndefined();
  });

  it("starts when package.json names its agents, a list that is wrong too: the runtime refuses that one", () => {
    const named = { framework: "vercel-ai", module: "./src/agent.ts", export: "agent" };
    for (const agents of [[named], [named, {}], "agent", null])
      expect(languages(project({ "src/agent.ts": agent }, { omega: { agents } }))).toEqual([
        "python-discovery",
        "node-discovery",
      ]);
    for (const omega of [undefined, null, [], { agent: [named] }])
      expect(languages(project({ "src/agent.ts": agent }, { omega }))).toEqual([
        "python-discovery",
      ]);
  });

  it("is searched as before in a project without Python", () => {
    const root = project({ "src/agent.ts": agent });
    rmSync(path.join(root, "agent.py"));
    expect(languages(root)).toEqual(["node-discovery"]);
  });
});

describe("the line about JavaScript that looks like an agent", () => {
  it("names the file, its export and its framework as package.json takes them", () => {
    const root = project({
      "src/agents/clerk.ts":
        'import { openai } from "@ai-sdk/openai";\nimport { ToolLoopAgent, tool } from "ai";\n\nexport const clerk: ToolLoopAgent<never> = new ToolLoopAgent({ model });\n',
      "src/mastra/agents/desk.ts":
        'import { Agent } from "@mastra/core/agent";\nexport const desk = new Agent({ name: "desk" });\n',
      "graph.mjs":
        'import { StateGraph } from "@langchain/langgraph";\nconst built = new StateGraph(State);\nexport const graph = built.compile();\n',
    });
    expect(javaScriptAgents(root)).toEqual([
      { framework: "langgraph-js", module: "./graph.mjs", export: "graph" },
      { framework: "vercel-ai", module: "./src/agents/clerk.ts", export: "clerk" },
      { framework: "mastra", module: "./src/mastra/agents/desk.ts", export: "desk" },
    ]);
    const line = javaScriptAgentsLine(root)!;
    expect(line).toMatch(
      /^omega: \.\/graph\.mjs, \.\/src\/agents\/clerk\.ts, \.\/src\/mastra\/agents\/desk\.ts look like JavaScript agents\. Beside Python agents Omega starts no JavaScript by itself\. To open them \(the files are run then\), write into package\.json: /,
    );
    // What it says to write opens them.
    writeFileSync(
      path.join(root, "package.json"),
      `{ "dependencies": { "ai": "7" }, ${line.slice(line.indexOf('"omega"'))} }`,
    );
    expect(languages(root)).toEqual(["python-discovery", "node-discovery"]);
    expect(javaScriptAgentsLine(root)).toBeUndefined();
  });

  it("does not name a graph that would not open: one that is not compiled, or one with a checkpointer of its own", () => {
    const graph =
      'import { StateGraph, MemorySaver } from "@langchain/langgraph";\nconst built = new StateGraph(State);\n';
    const root = project({
      "plan.mjs":
        'import { StateGraph } from "@langchain/langgraph";\nexport const plan = new StateGraph(State);\n',
      "saved.mjs": `${graph}export const graph = built.compile({\n  checkpointer: new MemorySaver(),\n});\n`,
      "short.mjs": `${graph}const checkpointer = new MemorySaver();\nexport const graph = built.compile({ checkpointer });\n`,
      "stops.mjs": `${graph}export const graph = built.compile({ interruptBefore: ["pay"] });\n`,
    });
    expect(javaScriptAgents(root)).toEqual([
      { framework: "langgraph-js", module: "./stops.mjs", export: "graph" },
    ]);
  });

  it("is not said of a file that does something when it is run, but of one with a main guard", () => {
    const does = Object.entries(OTHERS).filter(([, text]) =>
      /^(?:await |new |main|for |setInterval|cron|client|twilio|serve|createServer|Bun|Deno|app\.)/m.test(
        text,
      ),
    );
    expect(does.length).toBeGreaterThan(15);
    for (const [file, text] of does)
      expect(javaScriptAgentsLine(project({ [file]: text })), file).toBeUndefined();
    const guarded = `/*\n * The clerk.\n */\n${agent}if (process.argv[1] === import.meta.filename) {\n  console.log(await agent.generate({ prompt: "hi" }));\n}\n`;
    expect(javaScriptAgents(project({ "src/agent.ts": guarded }))).toEqual([
      { framework: "vercel-ai", module: "./src/agent.ts", export: "agent" },
    ]);
  });

  it("is not said where nothing looks like one, and never looks far", () => {
    const quiet = {
      "a.ts":
        'import { generateText } from "ai";\nexport const text = await generateText({ prompt: "new Agent" });\n',
      "b.ts": 'import { Agent } from "undici";\nexport const pool = new Agent();\n',
      "c.ts":
        'import { ToolLoopAgent } from "ai";\nexport const make = () => new ToolLoopAgent({ model });\nconst inner = new ToolLoopAgent({ model });\n',
      "dist/d.js": agent,
      "node_modules/x/e.js": agent,
      ".next/f.js": agent,
      "tests/g.ts": agent,
      "h.test.ts": agent,
      "next.config.mjs": agent,
      "i j.ts": agent,
      "large.ts": `${agent}${" ".repeat(300_000)}`,
    };
    expect(javaScriptAgentsLine(project(quiet))).toBeUndefined();
    const no = project({ "src/agent.ts": agent });
    writeFileSync(path.join(no, "package.json"), JSON.stringify({ dependencies: { react: "19" } }));
    expect(javaScriptAgentsLine(no)).toBeUndefined();
    expect(
      javaScriptAgents(
        project(
          Object.fromEntries(
            Array.from({ length: 9 }, (_, at) => [`src/agent${String(at)}.ts`, agent]),
          ),
        ),
      ),
    ).toHaveLength(3);
  });
});
