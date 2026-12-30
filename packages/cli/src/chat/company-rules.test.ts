/** What a company writes under `tools` holds in `omega web`, `omega code-worker` and `omega run` as in the chat, and its check that does not run there is named. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { commandsWrittenIn } from "@omega/core";
import type {
  AgentSpec,
  JsonObject,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  Sandbox,
  ToolCall,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCodeWorkerChatRuntime } from "../code-worker-chat-runtime.js";
import { mcpCommand } from "../mcp-command.js";
import { createWebChatServer } from "../web-command.js";
import { inPageTurn } from "../web-page-turn.js";
import {
  companysChecksLine,
  companysRules,
  companysRulesOfRun,
  companysWord,
  withStartedCommands,
} from "./company-rules.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { OMEGA_TOOL_CALL_ENV } from "./tool-call-ancestry.js";

let root: string;
let workspaceRoot: string;
let env: NodeJS.ProcessEnv;
let said: string;
const file = (name: string): string => path.join(workspaceRoot, name);
const company = (settings: unknown): void => {
  const settingsFile = path.join(root, "managed-settings.json");
  writeFileSync(settingsFile, typeof settings === "string" ? settings : JSON.stringify(settings));
  setManagedSettingsSystemPathForTests(settingsFile);
};
const lines = (about: string): readonly string[] =>
  said.split("\n").filter((line) => line.includes(about));

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-company-rules-")));
  workspaceRoot = path.join(root, "shop");
  mkdirSync(workspaceRoot);
  writeFileSync(file("notes.txt"), "SEEN\n");
  vi.stubEnv("HOME", root);
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_OFFLINE", "1");
  env = process.env;
  setManagedSettingsSystemPathForTests(path.join(root, "none.json"));
  recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test", env });
  said = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said += text.toString();
    return true;
  });
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

type Asked = readonly [name: string, args: JsonObject];
/** Makes the calls one after another and keeps what each was told. */
function caller(calls: readonly Asked[]): ModelProvider & { readonly told: string[] } {
  const told: string[] = [];
  const reply = (request: ModelRequest): ModelResponse => {
    const results = request.messages.filter(({ role }) => role === "tool");
    told.splice(
      0,
      told.length,
      ...results.map(({ content }) =>
        typeof content === "string" ? content : JSON.stringify(content),
      ),
    );
    const next = calls[results.length];
    if (next === undefined || !request.tools.some(({ name }) => name === next[0]))
      return { content: "VERDICT: CORRECT" };
    const call: ToolCall = { id: `call-${results.length}`, name: next[0], arguments: next[1] };
    return { content: "", toolCalls: [call] };
  };
  return {
    id: "company-rules",
    supports: ["text"],
    told,
    generate: async (request) => reply(request),
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      const response = reply(request);
      for (const toolCall of response.toolCalls ?? [])
        yield { kind: "model.stream.tool_call", toolCall };
      yield { kind: "model.stream.completed", response };
    },
  };
}

/** One message on the page; what each call was told. */
async function web(...calls: readonly Asked[]): Promise<readonly string[]> {
  const provider = caller(calls);
  const toolSelection = "shell,terminal_exec,file_read,file_write,file_delete";
  const server = await createWebChatServer({
    workspace: workspaceRoot,
    env,
    provider,
    toolSelection,
  });
  try {
    const response = await fetch(`${server.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: server.cookie },
      body: JSON.stringify({ message: "Go on.", sessionId: "company-rules" }),
    });
    await response.text();
    expect(response.status).toBe(200);
    return [...provider.told];
  } finally {
    await server.close();
  }
}

const PATHS = [
  ["as it starts by itself", ["--minimal"]],
  ["with --alpha-parity", ["--alpha-parity"]],
] as const;
/** One task of the worker; what each call was told, and what reached its sandbox. */
async function worker(flags: readonly string[], ...calls: readonly Asked[]) {
  const provider = caller(calls);
  const did: string[] = [];
  const sandbox: Sandbox = {
    mode: "local",
    run: async ({ args }) => {
      did.push(args?.at(-1) ?? "");
      return { exitCode: 0, stdout: "RAN\n", stderr: "", timedOut: false };
    },
    readFile: async (name) => {
      did.push(`read ${name}`);
      return "SEEN\n";
    },
    writeFile: async (name) => void did.push(`write ${name}`),
    listFiles: async () => [],
  };
  const agent: AgentSpec = {
    id: "omega-code-worker",
    name: "Omega Code Worker",
    instructions: "Use the tools.",
    model: provider.id,
    tools: [...new Set(calls.map(([name]) => name))],
  };
  await runCodeWorkerChatRuntime({
    args: flags,
    task: "Go on.",
    sandboxRoot: workspaceRoot,
    provider,
    agent,
    env,
    sandboxFactory: () => sandbox,
    sandboxKind: "local",
  }).catch(() => undefined);
  return { did, told: [...provider.told] };
}

const DENIED = (rule: string): RegExp =>
  new RegExp(
    `Blocked by managed settings: Tool .+ is denied by managed policy rule .+${rule.replaceAll("*", "\\*")}.+ It is a rule of the company: do not try to do the same in another way\\.`,
    "u",
  );

describe("what a company denies", () => {
  it("a command, by either name of the tool, also behind another one", async () => {
    company({ tools: { deny: ["shell:touch *"] } });
    const [one, two, three, other] = await web(
      ["shell", { command: "echo first && touch made.txt" }],
      ["terminal_exec", { command: "touch", args: ["made.txt"] }],
      ["terminal_exec", { command: "touch made.txt" }],
      ["shell", { command: "echo $HOME" }],
    );
    for (const told of [one, two, three]) expect(told).toMatch(DENIED("shell:touch *"));
    expect(existsSync(file("made.txt"))).toBe(false);
    expect(other).toContain('"exitCode":0');
    for (const [, flags] of PATHS) {
      const run = await worker(
        flags,
        ["terminal.exec", { cmd: "echo first && touch made.txt" }],
        // Words that the tool does not read change nothing.
        ["terminal.exec", { cmd: "true && touch made.txt", args: ["y"], command: "echo" }],
        ["terminal.exec", { cmd: "echo other" }],
      );
      expect(run.did).toEqual(["echo other"]);
      for (const told of run.told.slice(0, 2)) expect(told).toMatch(DENIED("shell:touch *"));
    }
  }, 60_000);

  it("a command whose name stands in a variable that it gets", async () => {
    company({ tools: { deny: ["shell:omega *", "shell:touch *"] } });
    const [told] = await web(["shell", { command: `$${OMEGA_TOOL_CALL_ENV} --version` }]);
    expect(told).toMatch(DENIED("shell:omega *"));
    vi.stubEnv("SHOP_TOOL", "touch");
    for (const [, flags] of PATHS) {
      const call = ["terminal.exec", { cmd: "$SHOP_TOOL made.txt" }] as const;
      expect((await worker([...flags, "--inherit-env"], call)).did).toEqual([]);
    }
  }, 60_000);

  it("a command of the worker behind another one, and in a variable, also on Windows", async () => {
    company({ tools: { deny: ["shell:touch *"], ask: ["terminal_exec"] } });
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const sandbox = { environmentOf: () => ({ SHOP_TOOL: "touch" }) };
    for (const cmd of ["touch made.txt", "echo first && touch made.txt", "$SHOP_TOOL made.txt"]) {
      const call = { toolName: "terminal.exec", arguments: { cmd } };
      const word = await companysWord(call, { root: workspaceRoot, env, sandbox });
      expect(word, cmd).toMatchObject({ decision: "deny" });
    }
    const other = { toolName: "terminal.exec", arguments: { cmd: "echo hello" } };
    expect(await companysWord(other, { root: workspaceRoot, env })).toMatchObject({
      decision: "ask",
    });
  });

  it("a program by its plain name, and also where another rule only asks", async () => {
    company({ tools: { deny: ["touch *"], ask: ["terminal.exec"] } });
    const place = { root: workspaceRoot, env };
    const call = { toolName: "terminal.exec", arguments: { cmd: "touch made.txt" } };
    expect(await companysWord(call, place)).toMatchObject({ decision: "deny" });
    const other = { toolName: "terminal.exec", arguments: { cmd: "echo hello" } };
    expect(await companysWord(other, place)).toMatchObject({ decision: "ask" });
    // A Mac starts the same program by capital letters.
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const capitals = { toolName: "shell", arguments: { command: "TOUCH made.txt" } };
    expect(await companysWord(capitals, place)).toMatchObject({ decision: "deny" });
  });

  it("a whole tool, under the name that it has in the chat", async () => {
    company({ tools: { deny: ["file_write", "terminal_exec", "file_read:*secret*"] } });
    const told = await web(
      ["file_write", { path: "made.txt", content: "x" }],
      ["shell", { command: "echo hello" }],
      ["file_read", { path: "secret.txt" }],
      ["file_read", { path: "notes.txt" }],
    );
    expect(told[0]).toMatch(DENIED("file_write"));
    expect(told[1]).toMatch(DENIED("terminal_exec"));
    expect(told[2]).toMatch(DENIED("file_read:*secret*"));
    expect(told[3]).toContain("SEEN");
    expect(existsSync(file("made.txt"))).toBe(false);
    for (const [, flags] of PATHS) {
      const run = await worker(
        flags,
        ["terminal.write_file", { path: "made.txt", content: "x" }],
        ["terminal.exec", { cmd: "echo hello" }],
        ["terminal.read_file", { path: "secret.txt" }],
        ["terminal.read_file", { path: "notes.txt" }],
      );
      expect(run.did).toEqual(["read notes.txt"]);
      for (const one of run.told.slice(0, 3)) expect(one).toContain("Blocked by managed settings");
    }
  }, 60_000);

  it("a tool of the worker by its own name too", async () => {
    company({ tools: { deny: ["terminal.exec:echo *"] } });
    const run = await worker(["--minimal"], ["terminal.exec", { cmd: "echo hello" }]);
    expect(run.did).toEqual([]);
  }, 60_000);

  it("a call that Omega cannot read has a sentence of its own, and no rule of the company in it", async () => {
    const unread = "cat <<END-OF\nx\nEND-OF";
    for (const kind of ["deny", "ask"]) {
      company({ tools: { [kind]: ["shell:touch *"] } });
      const [told, named] = await web(
        ["shell", { command: unread }],
        ["shell", { command: "touch made.txt" }],
      );
      expect(told).toContain("Omega could not read this command, so it did not run it.");
      expect(told).not.toMatch(/managed settings|rule of the company/iu);
      expect(named).toMatch(/managed settings/iu);
      for (const [, flags] of PATHS) {
        const run = await worker(flags, ["terminal.exec", { cmd: unread }]);
        expect(run.did).toEqual([]);
        expect(run.told[0]).toContain("Omega could not read this command");
        expect(run.told[0]).not.toMatch(/managed settings|rule of the company/iu);
      }
    }
  }, 60_000);

  it("by one name of a tool, also where a rule for its other name only asks", async () => {
    const call = { toolName: "terminal.exec", arguments: { cmd: "touch made.txt" } };
    for (const [deny, ask] of [
      ["terminal.exec", "shell"],
      ["shell", "terminal.exec"],
      ["terminal.exec:touch *", "shell:touch *"],
      ["shell:touch *", "terminal.exec:touch *"],
    ]) {
      company({ tools: { deny: [deny], ask: [ask] } });
      expect(await companysWord(call, { root: workspaceRoot, env }), deny).toMatchObject({
        decision: "deny",
      });
    }
  });

  it("everything, while its settings cannot be read", async () => {
    company("{");
    const [told] = await web(["shell", { command: "echo hello" }]);
    expect(told).toContain("Blocked by managed settings: managed settings failed closed");
    const call = { toolName: "file_read", arguments: { path: "notes.txt" } };
    expect(await companysWord(call, { root: workspaceRoot, env })).toMatchObject({
      decision: "deny",
    });
  }, 60_000);
});

describe("where a company wants a question", () => {
  beforeEach(() => company({ tools: { ask: ["shell:touch *", "file_write"] } }));

  it("the page cannot put it: the step does not run, and the page says so", async () => {
    const [one, two] = await web(
      ["shell", { command: "touch made.txt" }],
      ["file_write", { path: "made.txt", content: "x" }],
    );
    for (const told of [one, two])
      expect(told).toMatch(
        /Managed settings require approval: Tool .+ requires approval by managed policy rule .+ This page cannot ask, so it did not run\./u,
      );
    expect(existsSync(file("made.txt"))).toBe(false);
  }, 60_000);

  it("the worker has nobody to ask: it goes on, and one line for each rule says so", async () => {
    for (const [, flags] of PATHS) {
      said = "";
      const run = await worker(
        flags,
        ["terminal.exec", { cmd: "touch one.txt" }],
        ["terminal.exec", { cmd: "touch two.txt" }],
        ["terminal.write_file", { path: "made.txt", content: "x" }],
      );
      expect(run.did).toEqual(["touch one.txt", "touch two.txt", "write made.txt"]);
      expect(lines("requires approval")).toEqual([
        'omega code-worker: Tool "shell" requires approval by managed policy rule "shell:touch *". Nobody can be asked here, so the rule does not stop it.',
        'omega code-worker: Tool "file_write" requires approval by managed policy rule "file_write". Nobody can be asked here, so the rule does not stop it.',
      ]);
    }
  }, 60_000);
});

it("with --review a step runs only when the question about it can be put", async () => {
  company({ tools: { ask: ["box_run:touch *", "*touch made*"] } });
  const { options, withRules } = companysRulesOfRun({ get: () => undefined }, true);
  const { middleware, approvalRequired } = options;
  const call = (command: string) => ({ id: "one", name: "box_run", arguments: { command } });
  const before = (command: string) => middleware[0]?.beforeTool?.(call(command), {} as never);
  expect(await before("touch made.txt")).toBeUndefined();
  expect(approvalRequired?.(undefined, call("touch made.txt"))).toContain("require approval");
  // The program stands in a variable, or the line comes from elsewhere: the same look, so the same question.
  for (const hidden of ["RUN=touch; $RUN made.txt", "bash <<< 'touch made.txt'"]) {
    expect(await before(hidden), hidden).toBeUndefined();
    expect(approvalRequired?.(undefined, call(hidden)), hidden).toContain("require approval");
  }
  expect(await before("echo hello")).toBeUndefined();
  expect(approvalRequired?.(undefined, call("echo hello"))).toBeUndefined();
  // Who approves can write another command into the call.
  company({ tools: { deny: ["*touch made*"] } });
  const request = { toolName: "box_run", arguments: { command: "echo hello" } };
  const decide = (command: string) =>
    withRules(async () => ({ approved: true, arguments: { command } }))(
      request as never,
      {} as never,
    );
  expect(await decide("touch made.txt")).toMatchObject({
    approved: false,
    reason: expect.stringContaining("Blocked by managed settings"),
  });
  expect(await decide("echo other")).toMatchObject({ approved: true });
});

it("the page's note names a step that a rule wanted a question for", async () => {
  company({ tools: { ask: ["file_write"] } });
  const { pageNeedsAYes } = await import("../web-page-turn.js");
  const rules = companysRules({
    surface: "omega web",
    root: workspaceRoot,
    env,
    ask: "is a no",
    onAsk: pageNeedsAYes,
  });
  const notes: string[] = [];
  const page = { onNote: (line: string) => void notes.push(line), onRefused() {}, onShown() {} };
  await inPageTurn(page, async () => {
    const call = { id: "one", name: "file_write", arguments: { path: "made.txt" } };
    expect(await rules.beforeTool?.(call, {} as never)).toMatchObject({ result: { ok: false } });
  });
  expect(notes).toEqual([
    "omega web can't ask you yet, so this did not run: use file_write. To be asked, use `omega chat` in a terminal.",
  ]);
});

describe("omega run", () => {
  let prevCwd: string;
  let close = (): void => undefined;
  const SERVER = `import { createInterface } from "node:readline"; import { appendFileSync } from "node:fs";
createInterface({ input: process.stdin }).on("line", (line) => { const m = JSON.parse(line); if (!m.id) return;
  const say = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
  if (m.method === "initialize") say({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "orders", version: "1" } });
  else if (m.method === "tools/list") say({ tools: ["lookup", "count"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } })) });
  else if (m.method === "tools/call") { appendFileSync(${JSON.stringify("CALLED")}, m.params.name + "\\n"); say({ content: [{ type: "text", text: "done" }] }); } else say({}); });`;
  const called = (): readonly string[] =>
    existsSync(file("called")) ? readFileSync(file("called"), "utf8").trim().split("\n") : [];

  beforeEach(async () => {
    prevCwd = process.cwd();
    process.chdir(workspaceRoot);
    vi.stubEnv("OMEGA_OFFLINE", "");
    writeFileSync(file("server.mjs"), SERVER.replace("CALLED", file("called")));
    const add = ["add", "orders", process.execPath, file("server.mjs"), "--trusted"];
    expect(await mcpCommand(add, { env: { ...env }, cwd: workspaceRoot, stdout: () => {} })).toBe(
      0,
    );
    const names = ["orders_lookup", "orders_count"];
    const model = createServer((request, response) => {
      let text = "";
      request.on("data", (part) => (text += String(part)));
      request.on("end", () => {
        if (request.method !== "POST") return void response.writeHead(404).end();
        const body = JSON.parse(text) as { stream?: boolean; messages: { role: string }[] };
        const at = body.messages.filter(({ role }) => role === "tool").length;
        const call = {
          id: `c${at}`,
          type: "function",
          function: { name: names[at], arguments: "{}" },
        };
        const message =
          names[at] === undefined
            ? { role: "assistant", content: "done" }
            : { role: "assistant", content: null, tool_calls: [{ index: 0, ...call }] };
        const finish = names[at] === undefined ? "stop" : "tool_calls";
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        if (body.stream !== true) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              id: "c",
              object: "chat.completion",
              choices: [{ index: 0, message, finish_reason: finish }],
              usage,
            }),
          );
          return;
        }
        const chunk = (delta: object, reason: string | null): string =>
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }], usage })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`${chunk(message, null)}${chunk({}, finish)}data: [DONE]\n\n`);
      });
    });
    await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
    close = () => void model.close();
    const { port } = model.address() as AddressInfo;
    writeFileSync(
      file("providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "localfake",
            kind: "openai-compatible",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKeyEnv: "LOCALFAKE_KEY",
            defaultModel: "fake-1",
          },
        ],
      }),
    );
    vi.stubEnv("OMEGA_PROVIDERS_FILE", file("providers.json"));
    vi.stubEnv("LOCALFAKE_KEY", "local-test-key");
    writeFileSync(
      file("omega.agent.json"),
      JSON.stringify({
        id: "a",
        name: "A",
        instructions: "Use the tools.",
        model: "echo",
        tools: names,
      }),
    );
  });
  afterEach(() => {
    process.chdir(prevCwd);
    close();
  });

  const run = async (...more: readonly string[]): Promise<void> => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { main } = await import("../index.js");
    const before = process.exitCode;
    await main([
      "run",
      "--spec",
      "omega.agent.json",
      "--input",
      "go",
      "--backend",
      "localfake",
      ...more,
    ]);
    process.exitCode = before;
  };

  it("calls no tool of a connected server that the company denies, and the others as before", async () => {
    company({ tools: { deny: ["orders_lookup"] } });
    await run();
    expect(called()).toEqual(["count"]);
  }, 60_000);

  it("goes on with one line where the company wants a question and nobody approves", async () => {
    company({ tools: { ask: ["orders_*"] } });
    await run();
    expect(called()).toEqual(["lookup", "count"]);
    expect(lines("Nobody can be asked here")).toHaveLength(2);
  }, 60_000);

  it("puts the question to the person who approves with --review", async () => {
    company({ tools: { ask: ["orders_lookup"] } });
    await run("--review");
    expect(called()).toEqual(["count"]);
    expect(said).toContain("orders_lookup requires approval (request ");
    expect(said).not.toContain("Nobody can be asked here");
  }, 60_000);

  it("is as before without such rules", async () => {
    await run();
    expect(called()).toEqual(["lookup", "count"]);
    expect(said).not.toContain("managed");
  }, 60_000);
});

describe("a check that the company has before each step", () => {
  const LINE = (surface: string): string =>
    `${surface}: your company's check before each step or message does not run here.`;
  const check = [{ command: ["/usr/local/bin/check"] }];

  it("is named once at the start of both programs", async () => {
    company({ hooks: { PreToolUse: check } });
    await web();
    expect(lines("your company's check")).toEqual([LINE("omega web")]);
    for (const [, flags] of PATHS) {
      said = "";
      await worker(flags, ["terminal.exec", { cmd: "echo hello" }]);
      expect(lines("your company's check")).toEqual([LINE("omega code-worker")]);
    }
  }, 60_000);

  it("also one before each message; nothing is said of other hooks, of none, or when all are off", () => {
    for (const [settings, isNamed] of [
      [{ hooks: { UserPromptSubmit: check } }, true],
      [{ hooks: { Stop: check, SessionStart: check } }, false],
      [{ hooks: { PreToolUse: check }, disableHooks: true }, false],
      [{ tools: { deny: ["shell"] } }, false],
    ] as const) {
      company(settings);
      expect(companysChecksLine("omega web", env)).toBe(isNamed ? `${LINE("omega web")}\n` : "");
    }
  });
});

it("without a company's settings nothing is refused and nothing is said", async () => {
  const [ran, wrote] = await web(
    ["shell", { command: "echo hello" }],
    ["file_write", { path: "made.txt", content: "x" }],
  );
  expect(ran).toContain('"exitCode":0');
  expect(wrote).toContain("made.txt");
  for (const [, flags] of PATHS)
    expect((await worker(flags, ["terminal.exec", { cmd: "touch a" }])).did).toEqual(["touch a"]);
  expect(lines("compan")).toEqual([]);
}, 60_000);

describe("a very long line of a program that starts another one", () => {
  it.each([
    ["with many options", `watch ${"-a x ".repeat(2_000)}npm publish`],
    ["with many names that hold a blank", `${"a\\ b/c ".repeat(2_500)}`],
  ])(
    "is not read again and again, %s",
    (_, command) => {
      const first = commandsWrittenIn(command);
      const more = withStartedCommands(first, { command });
      expect(more?.commands.length).toBeLessThan(200);
    },
    20_000,
  );

  it("counts as not read to its end past the limit, so a rule that forbids still holds", () => {
    const command = `watch ${"-a x ".repeat(100)}npm publish`;
    expect(withStartedCommands(commandsWrittenIn(command), { command })?.unread).toBe(true);
  });
});
