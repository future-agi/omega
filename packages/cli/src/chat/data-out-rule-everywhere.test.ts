import {
  createCorePersonalTools,
  defineTool,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  LocalSandbox,
  NoopSandbox,
  withBuiltInToolIdentity,
  type ModelProvider,
  type ModelResponse,
  type ToolAnnotations,
} from "@omega/core";
import os from "node:os";
import { describe, expect, it } from "vitest";
import {
  chatApprovalPosture,
  createUntrustedTurnReadTracker,
  makeChatApproveTool,
} from "./approval-gate.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const stub = (name: string, annotations: ToolAnnotations, ran: string[]) =>
  defineTool({
    name,
    description: `Stub ${name}.`,
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        path: { type: "string" },
        command: { type: "string" },
      },
    },
    annotations: withBuiltInToolIdentity(name, { title: name, ...annotations }),
    async execute() {
      ran.push(name);
      return { content: "text" };
    },
  });

/** A session without any memory tool: `answer` is what each run's model says, by the id of its agent. */
function sessionWithoutMemory(
  answer: (agentId: string, step: number) => Promise<ModelResponse> | ModelResponse,
  options: { readonly nobody?: boolean } = {},
) {
  const ran: string[] = [],
    prompts: ChatConfirmRequest[] = [],
    steps = new Map<string, number>();
  let stderr = "";
  const tools = [
    stub("mcp__issues__list", { readOnly: true, approval: { mode: "never" } }, ran),
    stub("file_read", { readOnly: true, approval: { mode: "never" } }, ran),
    stub("note_show", { readOnly: true, approval: { mode: "never" } }, ran),
    stub(
      "terminal_exec",
      { readOnly: false, approval: { mode: "always", reason: "Commands ask first." } },
      ran,
    ),
  ];
  const io: ChatCommandIo = {
    env: {},
    stderr: {
      write: (text: string) => {
        stderr += text;
        return true;
      },
    },
    ...(options.nobody === true
      ? {}
      : {
          confirm: async (request: ChatConfirmRequest) => {
            prompts.push(request);
            return false;
          },
        }),
  };
  const provider: ModelProvider = {
    id: "test-model",
    supports: ["text"],
    async generate(request) {
      const step = steps.get(request.agent.id) ?? 0;
      steps.set(request.agent.id, step + 1);
      return answer(request.agent.id, step);
    },
  };
  const { app } = createChatOmegaRuntime({
    args: ["--lean"],
    cfgArgs: [],
    provider,
    model: "test-model",
    tools,
    memory: new InMemoryMemoryStore(),
    approveTool: makeChatApproveTool(
      io,
      false,
      new LocalSandbox({ mode: "local", root: os.tmpdir(), inheritEnv: false }),
      true,
      () => [],
      undefined,
      undefined,
      () => "default",
      undefined,
      () => true,
    ),
    ...chatApprovalPosture(
      () => "default",
      () => true,
    ),
    sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(),
    isTty: false,
    json: true,
    io,
    ...(options.nobody === true
      ? { reducedRunStop: { directory: os.tmpdir(), why: "this session has no terminal" } }
      : {}),
  });
  const agent = (id: string): void => {
    app.registerAgent({
      spec: {
        id,
        name: id,
        model: "test-model",
        instructions: "Help.",
        tools: tools.map(({ name }) => name),
      },
      tools,
    });
  };
  return { app, agent, ran, prompts, stderr: () => stderr };
}

const call = (id: string, name: string, args: Record<string, string>): ModelResponse => ({
  content: "",
  toolCalls: [{ id, name, arguments: args }],
});
const FETCH = call("fetch", "mcp__issues__list", { url: "page 1" });
const ENV = call("env", "file_read", { path: ".env" });
const LOOK = call("look", "terminal_exec", { command: "pwd" });
const DONE: ModelResponse = { content: "done" };

describe("the rule about data that could be sent out, in a session that has no `remember` tool", () => {
  it("asks before a command once the turn has read something from outside and something private", async () => {
    const chat = sessionWithoutMemory((_, step) => [FETCH, ENV, LOOK][step] ?? DONE);
    chat.agent("omega-chat");
    await chat.app.run("omega-chat", { input: "Go." });
    expect(chat.prompts.map(({ factor }) => factor)).toEqual(["trifecta_egress"]);
    expect(chat.ran).toEqual(["mcp__issues__list", "file_read"]);
  });

  it.each([
    ["outside", FETCH],
    ["private", call("note", "note_show", { path: ".env" })],
  ])("asks nothing after only one of the two: %s", async (_name, only) => {
    const chat = sessionWithoutMemory((_, step) => [only, LOOK][step] ?? DONE);
    chat.agent("omega-chat");
    await chat.app.run("omega-chat", { input: "Go." });
    expect(chat.prompts).toEqual([]);
    expect(chat.ran.at(-1)).toBe("terminal_exec");
  });

  it("stops no run where nobody can answer: the call goes on, with one line on stderr", async () => {
    const chat = sessionWithoutMemory((_, step) => [FETCH, ENV, LOOK][step] ?? DONE, {
      nobody: true,
    });
    chat.agent("omega-chat");
    await chat.app.run("omega-chat", { input: "Go." });
    expect(chat.ran).toEqual(["mcp__issues__list", "file_read", "terminal_exec"]);
    expect(chat.stderr().match(/nobody can answer a question here/gu)).toHaveLength(1);
  });

  it("begins each message of the chat with nothing read", async () => {
    const chat = sessionWithoutMemory((_, step) => [FETCH, ENV, DONE, LOOK][step] ?? DONE);
    chat.agent("omega-chat");
    await chat.app.run("omega-chat", { input: "Read." });
    await chat.app.run("omega-chat", { input: "Look." });
    expect(chat.prompts).toEqual([]);
    expect(chat.ran.at(-1)).toBe("terminal_exec");
  });
});

describe("the same rule for the members of a team that runs in this process", () => {
  const gate = () => {
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open: () => open(), opened };
  };

  it("keeps what a member has read when another member begins", async () => {
    const hasRead = gate(),
      hasBegun = gate();
    const chat = sessionWithoutMemory(async (id, step) => {
      if (id === "member-b") {
        if (step === 0) hasBegun.open();
        return DONE;
      }
      if (step === 2) {
        hasRead.open();
        await hasBegun.opened;
      }
      return [FETCH, ENV, LOOK][step] ?? DONE;
    });
    chat.agent("member-a");
    chat.agent("member-b");
    const first = chat.app.run("member-a", { input: "Read and look." });
    await hasRead.opened;
    await Promise.all([first, chat.app.run("member-b", { input: "Nothing." })]);
    expect(chat.prompts.map(({ factor }) => factor)).toEqual(["trifecta_egress"]);
    expect(chat.ran).not.toContain("terminal_exec");
  });

  it("keeps it for the others when the member that read it is done", async () => {
    const isDone = gate(),
      hasBegun = gate();
    const chat = sessionWithoutMemory(async (id, step) => {
      if (id === "member-a") {
        if (step === 0) await hasBegun.opened;
        return [FETCH, ENV][step] ?? DONE;
      }
      if (step === 0) {
        hasBegun.open();
        await isDone.opened;
      }
      return [LOOK][step] ?? DONE;
    });
    chat.agent("member-a");
    chat.agent("member-b");
    const reader = chat.app.run("member-a", { input: "Read." }).then(isDone.open);
    await Promise.all([reader, chat.app.run("member-b", { input: "Look." })]);
    expect(chat.prompts.map(({ factor }) => factor)).toEqual(["trifecta_egress"]);
  });

  it("forgets it when the whole team is done", async () => {
    const chat = sessionWithoutMemory(
      (id, step) => (id === "member-a" ? [FETCH, ENV][step] : [LOOK][step]) ?? DONE,
    );
    chat.agent("member-a");
    chat.agent("member-b");
    await chat.app.run("member-a", { input: "Read." });
    await chat.app.run("member-b", { input: "Look." });
    expect(chat.prompts).toEqual([]);
    expect(chat.ran.at(-1)).toBe("terminal_exec");
  });

  it("forgets what a member that broke off had read as soon as the person sends a message", async () => {
    const chat = sessionWithoutMemory((id, step) => {
      if (id === "member-a" && step === 2) throw new Error("the model is gone");
      return (id === "member-a" ? [FETCH, ENV][step] : [LOOK][step]) ?? DONE;
    });
    chat.agent("member-a");
    chat.agent("omega-chat");
    await expect(chat.app.run("member-a", { input: "Read." })).rejects.toThrow();
    await chat.app.run("omega-chat", { input: "Look." });
    expect(chat.prompts).toEqual([]);
    expect(chat.ran.at(-1)).toBe("terminal_exec");
  });
});

it("a tracker that knows no members treats each run without a parent as a new turn, as before", () => {
  const tracker = createUntrustedTurnReadTracker(createCorePersonalTools());
  tracker.markUntrustedRead("a page");
  tracker.middleware.beforeAgent!({ agentId: "any", context: { runId: "r1" } } as never);
  expect(tracker.hasUntrustedTurnRead()).toBe(false);
});
