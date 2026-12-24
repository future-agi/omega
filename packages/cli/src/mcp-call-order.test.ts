import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  defineTool,
  OmegaRuntime,
  projectCapabilityToolDefinition,
  ProviderRegistry,
  ToolRegistry,
  type McpClient,
  type ModelProvider,
  type ToolDefinition,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadChatMcpTools } from "./chat/mcp-bridge.js";
import { main } from "./cli-main.js";
import { mcpCommand } from "./mcp-command.js";
import { keepProjectToolsInTurn } from "./mcp-call-order.js";
import { bridgeRunMcpServers } from "./run-mcp.js";

/** A server whose read-only tool gives the next page. Calls that overlap all read the page the first one found. */
const PAGER = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
let page = 0;
const say = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return say(id, { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "pager", version: "1" } });
  if (method === "tools/list") return say(id, { tools: [{ name: "next_page", description: "The next page.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
  if (method === "resources/list") {
    appendFileSync(process.argv[2], "list-start ");
    await new Promise((resolve) => setTimeout(resolve, 60));
    appendFileSync(process.argv[2], "list-end ");
    return say(id, { resources: [{ uri: "memo://a", name: "a" }] });
  }
  if (method === "tools/call") {
    const read = page;
    await new Promise((resolve) => setTimeout(resolve, 60));
    page = read + 1;
    appendFileSync(process.argv[2], "page" + read + " ");
    return say(id, { content: [{ type: "text", text: "page " + read }] });
  }
  say(id, {});
});
`;

const FOUR_PAGES = "page0 page1 page2 page3 ";

let dir: string;
let log: string;
let server: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-order-"));
  log = path.join(dir, "log");
  server = path.join(dir, "server.mjs");
  env = { ...process.env, OMEGA_HOME: path.join(dir, "home"), HOME: dir };
  delete env.OMEGA_PROFILE;
  await writeFile(server, PAGER);
  await writeFile(log, "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const addPager = async (): Promise<void> =>
  expect(
    await mcpCommand(["add", "pager", process.execPath, server, log, "--trusted"], {
      env,
      cwd: dir,
      stdout: () => {},
    }),
  ).toBe(0);

/** Lets a model ask for `names` in one answer, with room for four calls at once, and returns the tools' results. */
async function askInOneAnswer(tools: ToolRegistry, names: readonly string[], input: object = {}) {
  let turns = 0;
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate() {
      turns += 1;
      return turns === 1
        ? {
            content: "",
            toolCalls: names.map((name, index) => ({
              id: `call-${index}`,
              name,
              arguments: { ...input },
            })),
          }
        : { content: "Done." };
    },
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    toolConcurrency: 4,
  });
  const agent = {
    id: "reader",
    name: "Reader",
    instructions: "Read.",
    model: "scripted",
    tools: [...new Set(names)],
    sandbox: { mode: "none" as const },
  };
  return (await runtime.run(agent, { input: "go" })).toolResults;
}

describe("the calls of one answer to a trusted MCP server", () => {
  let clients: McpClient[];

  beforeEach(() => {
    clients = [];
  });
  afterEach(async () => {
    for (const client of clients) await client.close?.();
  });

  const chatTools = async (): Promise<ToolDefinition[]> =>
    (
      await loadChatMcpTools(
        [{ name: "pager", command: process.execPath, args: [server, log], trusted: true }],
        { env },
        { onClient: (client) => clients.push(client) },
      )
    ).tools;

  it("run one after another in chat", async () => {
    const tools = new ToolRegistry();
    for (const tool of await chatTools()) tools.register(tool);
    await writeFile(log, "");
    const results = await askInOneAnswer(tools, Array(4).fill("pager_next_page"));
    expect(results.map((result) => result.ok)).toEqual([true, true, true, true]);
    expect(await readFile(log, "utf8")).toBe(FOUR_PAGES);
  });

  it("run one after another in chat for the tool that reads the server's resources", async () => {
    const tools = new ToolRegistry();
    for (const tool of await chatTools()) tools.register(tool);
    await writeFile(log, "");
    await askInOneAnswer(tools, ["pager_mcp_resources", "pager_mcp_resources"], { action: "list" });
    expect(await readFile(log, "utf8")).toBe("list-start list-end list-start list-end ");
  });

  it("leave Omega's own reads side by side", async () => {
    let running = 0;
    let most = 0;
    const tools = new ToolRegistry().register(
      defineTool({
        name: "read_file",
        description: "Read a file.",
        inputSchema: { type: "object" },
        annotations: { readOnly: true, risk: "low" },
        async execute() {
          running += 1;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 60));
          running -= 1;
          await appendFile(log, "file ");
          return "text";
        },
      }),
    );
    for (const tool of await chatTools()) tools.register(tool);
    await writeFile(log, "");
    await askInOneAnswer(tools, ["read_file", "read_file", "pager_next_page", "pager_next_page"]);
    expect(most).toBe(2);
    expect(await readFile(log, "utf8")).toBe("file file page0 page1 ");
  });

  it.each([
    [undefined, FOUR_PAGES],
    [4, "page0 page0 page0 page0 "],
  ] as const)(
    "in a run whose spec has toolConcurrency %s give %s",
    async (toolConcurrency, expected) => {
      await addPager();
      const tools = new ToolRegistry();
      const spec = {
        id: "reader",
        name: "Reader",
        instructions: "Read.",
        model: "scripted",
        tools: ["pager_next_page"],
        ...(toolConcurrency === undefined ? {} : { toolConcurrency }),
      };
      const bridge = await bridgeRunMcpServers([], tools, spec, { env, stderr: () => {} });
      try {
        await askInOneAnswer(tools, Array(4).fill("pager_next_page"));
      } finally {
        await bridge?.close();
      }
      expect(await readFile(log, "utf8")).toBe(expected);
    },
  );
});

describe("the tools a project declares", () => {
  const spec = { id: "reader", name: "Reader", instructions: "Read.", model: "scripted" };
  const orders = (toolConcurrency?: number): unknown[] => {
    const tools = new ToolRegistry();
    for (const [name, metadata] of [
      ["next_page", {}],
      ["shared_page", { executionOrder: "serial" }],
      ["last_page", {}],
    ] as const)
      tools.register(projectCapabilityToolDefinition({ name, annotations: { metadata } }, "x"));
    keepProjectToolsInTurn(
      tools,
      toolConcurrency === undefined ? spec : { ...spec, toolConcurrency },
    );
    return tools
      .list()
      .map((tool) => [tool.name, tool.annotations?.metadata?.executionOrder ?? "none"]);
  };

  it("run in turn, and one that names its own order keeps it", () => {
    expect(orders()).toEqual([
      ["next_page", "in-turn"],
      ["shared_page", "serial"],
      ["last_page", "in-turn"],
    ]);
  });

  it("are left alone when the spec has its own toolConcurrency", () => {
    expect(orders(4)).toEqual([
      ["next_page", "none"],
      ["shared_page", "serial"],
      ["last_page", "none"],
    ]);
  });
});

describe("omega run", () => {
  let model: Server;

  beforeEach(async () => {
    model = createServer((request, response) => {
      let body = "";
      request
        .setEncoding("utf8")
        .on("data", (chunk: string) => {
          body += chunk;
        })
        .on("end", () => {
          const messages = request.url?.includes("chat/completions")
            ? (JSON.parse(body) as { messages: { role: string }[] }).messages
            : undefined;
          if (messages === undefined)
            return void response.end(JSON.stringify({ object: "list", data: [] }));
          const { tools } = JSON.parse(body) as { tools: { function: { name: string } }[] };
          const answered = messages.some((message) => message.role === "tool");
          const delta = answered
            ? { role: "assistant", content: "Done." }
            : {
                role: "assistant",
                tool_calls: [0, 1, 2, 3].map((index) => ({
                  index,
                  id: `call-${index}`,
                  type: "function",
                  function: { name: tools[0]?.function.name, arguments: "{}" },
                })),
              };
          response.setHeader("content-type", "text/event-stream");
          response.end(
            `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "stub", choices: [{ index: 0, delta, finish_reason: answered ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
          );
        });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      model.close(() => resolve());
      model.closeAllConnections();
    });
  });

  /** `omega run` of a spec that names one tool; the model asks for it four times in one answer. */
  async function runWithTool(tool: string, ...flags: string[]): Promise<string> {
    const spec = path.join(dir, "agent.json");
    await writeFile(
      spec,
      JSON.stringify({
        id: "reader",
        name: "Reader",
        instructions: "Read.",
        model: "stub",
        tools: [tool],
      }),
    );
    const address = model.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP address");
    const exitCode = process.exitCode;
    let stdout = "";
    const quiet = [
      vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        stdout += String(chunk);
        return true;
      }),
      vi.spyOn(process.stderr, "write").mockReturnValue(true),
    ];
    vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME);
    vi.stubEnv("OPENAI_API_KEY", ["sk", "fake"].join("-"));
    vi.stubEnv("OPENAI_BASE_URL", `http://127.0.0.1:${address.port}/v1`);
    try {
      process.exitCode = undefined;
      await main([
        "run",
        "--spec",
        spec,
        "--input",
        "go",
        "--no-learning",
        "--backend",
        "openai",
        "--model",
        "stub",
        ...flags,
      ]);
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      for (const spy of quiet) spy.mockRestore();
      process.exitCode = exitCode;
    }
    return stdout;
  }

  it("reads every page of a list that a trusted MCP server gives page by page", async () => {
    await addPager();
    await runWithTool("pager_next_page");
    expect(await readFile(log, "utf8")).toBe(FOUR_PAGES);
  });

  it("finishes each call to a tool the project declares before the next one starts", async () => {
    await writeFile(
      path.join(dir, "omega.capabilities.json"),
      JSON.stringify({
        protocol: "omega-project-capabilities/v0",
        tools: [{ name: "next_page", description: "The next page." }],
      }),
    );
    const events = await runWithTool("next_page", "--events");
    expect(events.match(/(?<="tool\.)(started|finished)(?=")/g)).toEqual(
      Array(4).fill(["started", "finished"]).flat(),
    );
  });
});
