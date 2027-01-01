import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { JsonObject, ModelProvider, ModelRequest, ToolCall } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpServer, createOmegaAcpBackend, type OmegaAcpBackendOptions } from "./acp-server.js";

interface Rpc {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

/** A card as the editor gets it with `session/request_permission`. */
interface Card {
  readonly toolCall: {
    readonly toolCallId: string;
    readonly title: string;
    readonly kind?: string;
    readonly content?: readonly Record<string, unknown>[];
  };
  readonly options: readonly { readonly optionId: string; readonly kind: string }[];
}

type Update = Record<string, unknown> & { readonly sessionUpdate: string };
/** What the person does with a card: the id of an answer, or a whole JSON-RPC reply. */
type Answer = string | { readonly result?: unknown; readonly error?: unknown };

interface Step {
  readonly name: string;
  readonly input: JsonObject;
}

const call = (name: string, input: JsonObject): Step => ({ name, input });

/** An editor connected to the real server over JSON-RPC, with a model that makes the calls of one step at a time. */
async function editor(
  root: string,
  steps: readonly (readonly Step[])[],
  options: {
    readonly mode?: string;
    readonly answer?: (card: Card, nth: number) => Answer | Promise<Answer>;
    readonly backend?: OmegaAcpBackendOptions;
    /** Runs while the model thinks, before its nth answer. */
    readonly meanwhile?: (nth: number) => Promise<unknown> | undefined;
  } = {},
) {
  const requests: ModelRequest[] = [];
  let step = 0;
  const provider: ModelProvider = {
    id: "acp-fixture-model",
    supports: ["text"],
    async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      const calls = steps[step];
      step += 1;
      await options.meanwhile?.(step);
      return calls === undefined
        ? { content: "Done." }
        : {
            content: "",
            toolCalls: calls.map(
              ({ name, input }, index): ToolCall => ({
                id: `call-${step}-${index + 1}`,
                name,
                arguments: input,
              }),
            ),
          };
    },
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const server = new AcpServer({
    input,
    output,
    backend: createOmegaAcpBackend({ provider, env: { HOME: root }, ...options.backend }),
  });
  server.start();
  const cards: Card[] = [];
  const updates: Update[] = [];
  /** Everything the server sent, in order: the kind of an update, or `question`. */
  const order: string[] = [];
  const waiting = new Map<string | number, (message: Rpc) => void>();
  const write = (message: object): void => {
    input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  let rest = "";
  output.on("data", (chunk: Buffer) => {
    rest += chunk.toString("utf8");
    for (let end = rest.indexOf("\n"); end !== -1; end = rest.indexOf("\n")) {
      const message = JSON.parse(rest.slice(0, end)) as Rpc;
      rest = rest.slice(end + 1);
      if (message.method === "session/request_permission") {
        const card = message.params as unknown as Card;
        cards.push(card);
        order.push("question");
        void Promise.resolve(options.answer?.(card, cards.length) ?? "allow_once").then((answer) =>
          write({
            id: message.id,
            ...(typeof answer === "string"
              ? { result: { outcome: { outcome: "selected", optionId: answer } } }
              : answer),
          }),
        );
      } else if (message.method === "session/update") {
        const update = message.params?.["update"] as Update;
        updates.push(update);
        order.push(
          [update.sessionUpdate, update["status"]].filter((part) => part !== undefined).join(" "),
        );
      } else if (message.id !== undefined) waiting.get(message.id)?.(message);
    }
  });
  let id = 0;
  const request = (method: string, params: object): Promise<Rpc> =>
    new Promise((resolve) => {
      id += 1;
      waiting.set(id, resolve);
      write({ id, method, params });
    });
  const initialized = await request("initialize", { protocolVersion: 1 });
  const created = await request("session/new", {
    cwd: root,
    mcpServers: [],
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
  });
  const sessionId = created.result?.["sessionId"] as string;
  return {
    server,
    cards,
    updates,
    order,
    requests,
    initialized,
    request,
    sessionId,
    prompt: async () =>
      (await request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go on." }] }))
        .result?.["stopReason"],
    setMode: (modeId: string) => request("session/set_mode", { sessionId, modeId }),
    offered: (nth = 0) => requests[nth]?.tools.map((tool) => String(tool.name)) ?? [],
    /** What the model read as the result of the calls of a step, as one text. */
    toModel: () =>
      (requests.at(-1)?.messages ?? [])
        .filter((message) => message.role === "tool")
        .map((message) => String(message.content))
        .join("\n"),
    last: (toolCallId: string) =>
      updates.filter((update) => update["toolCallId"] === toolCallId).at(-1),
  };
}

describe("the agent of an editor session changes the workspace only after a yes", () => {
  let base: string;
  let root: string;
  const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
  const servers: AcpServer[] = [];
  const start = async (...args: Parameters<typeof editor>) => {
    const session = await editor(...args);
    servers.push(session.server);
    return session;
  };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-acp-actions-")));
    root = path.join(base, "workspace");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "app.ts"), "export const greeting = 'hello';\n");
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    rmSync(base, { recursive: true, force: true });
  });

  const edit = call("edit_file", {
    path: "src/app.ts",
    oldString: "'hello'",
    newString: "'hello omega'",
  });
  const edited = "export const greeting = 'hello omega';\n";

  it("shows an edit as a diff, asks, and writes after the yes", async () => {
    const session = await start(root, [[edit]], {
      answer: () => {
        expect(read("src/app.ts")).toContain("'hello'");
        return "allow_once";
      },
    });
    expect(await session.prompt()).toBe("end_turn");
    expect(read("src/app.ts")).toBe(edited);
    const diff = {
      type: "diff",
      path: path.join(root, "src/app.ts"),
      oldText: "export const greeting = 'hello';\n",
      newText: edited,
    };
    expect(session.cards).toHaveLength(1);
    expect(session.cards[0]?.toolCall).toMatchObject({
      toolCallId: "call-1-1",
      title: "Edit src/app.ts",
      kind: "edit",
      content: [diff],
    });
    expect(session.order).toEqual([
      "tool_call pending",
      "question",
      "tool_call_update in_progress",
      "tool_call_update completed",
      "agent_message_chunk",
    ]);
    expect(session.last("call-1-1")).toMatchObject({ status: "completed", content: [diff] });
  });

  it("writes a new file and runs a command, each after its own yes", async () => {
    const session = await start(root, [
      [call("file_write", { path: "src/new/note.md", content: "one\n" })],
      [call("shell", { command: "cat note.md && echo two >> note.md", cwd: "src/new" })],
    ]);
    expect(await session.prompt()).toBe("end_turn");
    expect(read("src/new/note.md")).toBe("one\ntwo\n");
    expect(session.cards.map(({ toolCall }) => [toolCall.kind, toolCall.title])).toEqual([
      ["edit", "Create src/new/note.md"],
      ["execute", "cat note.md && echo two >> note.md"],
    ]);
    expect(JSON.stringify(session.cards[1]?.toolCall.content)).toContain("folder: src/new");
    expect(session.toModel()).toContain('"stdout":"one\\n"');
    expect(session.last("call-2-1")).toMatchObject({
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "one" } }],
    });
  });

  it.each<[string, Answer]>([
    ["the no on the card", "reject_once"],
    ["an answer that was not offered", "allow_everything"],
    ["the session's yes where it was not offered", "allow_always"],
    ["a closed card", { result: { outcome: { outcome: "cancelled" } } }],
    ["an editor that cannot ask", { error: { code: -32601, message: "Method not found" } }],
  ])("takes %s as a no", async (_what, answer) => {
    writeFileSync(path.join(root, "old.txt"), "keep");
    const session = await start(root, [[call("file_delete", { path: "old.txt" })]], {
      answer: () => answer,
    });
    expect(await session.prompt()).toBe("end_turn");
    expect(read("old.txt")).toBe("keep");
    expect(session.cards).toHaveLength(1);
    expect(session.last("call-1-1")).toMatchObject({ status: "failed" });
    expect(session.toModel()).toContain("did not run");
  });

  it("leaves the file and runs no command after a no", async () => {
    const session = await start(root, [[edit, call("shell", { command: "touch ran.txt" })]], {
      answer: () => "reject_once",
    });
    await session.prompt();
    expect(read("src/app.ts")).not.toBe(edited);
    expect(existsSync(path.join(root, "ran.txt"))).toBe(false);
    expect(session.toModel().match(/Declined: the person said no/gu)).toHaveLength(2);
  });

  it.each(["read-only", "plan"])("changes nothing in %s mode, and asks nothing", async (mode) => {
    const session = await start(
      root,
      [[edit, call("shell", { command: "touch ran.txt" }), call("file_delete", { path: "src" })]],
      { mode },
    );
    expect(await session.prompt()).toBe("end_turn");
    expect(session.cards).toEqual([]);
    expect(read("src/app.ts")).not.toBe(edited);
    expect(existsSync(path.join(root, "ran.txt"))).toBe(false);
    expect(session.offered()).toEqual([
      "file_list",
      "file_read",
      "grep",
      "find_files",
      ...(mode === "plan" ? ["write_todos"] : []),
    ]);
    expect(session.updates.filter((update) => update["status"] === "failed")).toHaveLength(3);
  });

  it("does not write when the person goes to Plan while the card is open", async () => {
    const session = await start(root, [[edit]], {
      answer: async () => {
        await session.setMode("plan");
        return "allow_once";
      },
    });
    await session.prompt();
    expect(read("src/app.ts")).not.toBe(edited);
    expect(session.toModel()).toContain("plan mode (read-only)");
    // The next request of the same turn is already the one of the new mode.
    expect(session.offered(0)).toContain("edit_file");
    expect(session.offered(1)).not.toContain("edit_file");
  });

  it("does not write over a file that changed while the card was open", async () => {
    const session = await start(root, [[edit]], {
      answer: () => {
        writeFileSync(
          path.join(root, "src", "app.ts"),
          "export const greeting = 'hello'; // mine\n",
        );
        return "allow_once";
      },
    });
    await session.prompt();
    expect(read("src/app.ts")).toBe("export const greeting = 'hello'; // mine\n");
    expect(session.toModel()).toContain("The file changed after the person was shown this change");
  });

  it("stops at once, and changes nothing, when the turn is cancelled at the card", async () => {
    const session = await start(root, [[edit, call("shell", { command: "touch ran.txt" })]], {
      answer: async () => {
        await session.request("session/cancel", { sessionId: session.sessionId });
        return "allow_once";
      },
    });
    expect(await session.prompt()).toBe("cancelled");
    expect(session.cards).toHaveLength(1);
    expect(session.requests).toHaveLength(1);
    expect(read("src/app.ts")).not.toBe(edited);
    expect(existsSync(path.join(root, "ran.txt"))).toBe(false);
  });

  it("asks about no protected file and no file outside the folder, and touches none", async () => {
    writeFileSync(path.join(root, ".env"), "KEY=old");
    writeFileSync(path.join(base, "outside.txt"), "old");
    symlinkSync(".env", path.join(root, "notes.md"));
    symlinkSync("../outside.txt", path.join(root, "escape.md"));
    const write = (file: string) => call("file_write", { path: file, content: "new" });
    const session = await start(root, [
      [
        write(".env"),
        write("notes.md"),
        write("escape.md"),
        write("../outside.txt"),
        write(".git/hooks/pre-commit"),
        call("file_delete", { path: ".env" }),
        call("file_delete", { path: "." }),
        call("shell", { command: "cat .env" }),
        call("shell", { command: "sudo ls" }),
        call("shell", { command: "ls", cwd: "../" }),
        call("shell", { command: "ls", cwd: ".git" }),
      ],
    ]);
    await session.prompt();
    expect(session.cards).toEqual([]);
    expect(session.updates.filter((update) => update["status"] === "failed")).toHaveLength(11);
    expect(read(".env")).toBe("KEY=old");
    expect(readFileSync(path.join(base, "outside.txt"), "utf8")).toBe("old");
  });

  it("deletes a link and not what it leads to, and no folder that holds a protected file", async () => {
    symlinkSync("src/app.ts", path.join(root, "link.ts"));
    mkdirSync(path.join(root, "pkg", "deep"), { recursive: true });
    writeFileSync(path.join(root, "pkg", "deep", ".env.production"), "KEY=old");
    mkdirSync(path.join(root, "out"));
    writeFileSync(path.join(root, "out", "a.js"), "");
    const remove = (file: string, recursive = true) =>
      call("file_delete", { path: file, ...(recursive ? { recursive } : {}) });
    const session = await start(root, [
      [remove("link.ts", false), remove("pkg"), remove("out", false), remove("out")],
    ]);
    await session.prompt();
    expect(lstatSync(path.join(root, "link.ts"), { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(path.join(root, "src", "app.ts"))).toBe(true);
    expect(read("pkg/deep/.env.production")).toBe("KEY=old");
    expect(existsSync(path.join(root, "out"))).toBe(false);
    // `out` without `recursive` cannot work, so nobody is asked about it.
    expect(session.cards.map(({ toolCall }) => toolCall.toolCallId)).toEqual([
      "call-1-1",
      "call-1-2",
      "call-1-4",
    ]);
  });

  it("does not ask about a call that cannot work", async () => {
    const session = await start(root, [
      [
        call("edit_file", { path: "src/app.ts", oldString: "not there", newString: "x" }),
        call("edit_file", { path: "src/none.ts", oldString: "a", newString: "b" }),
        call("file_write", { path: "src/a.ts" }),
        call("shell", {}),
        call("file_delete", { path: "src/none.ts" }),
        call("file_move", { from: "src/app.ts", to: "src/b.ts" }),
      ],
    ]);
    await session.prompt();
    expect(session.cards).toEqual([]);
    expect(session.updates.filter((update) => update["status"] === "failed")).toHaveLength(6);
  });

  it("keeps a yes for the session to what the card named", async () => {
    const write = (file: string) => call("file_write", { path: file, content: "{}" });
    const test = call("shell", { command: "echo tested" });
    const session = await start(
      root,
      [
        [edit, write("src/b.json"), write(".vscode/tasks.json"), write(".vscode/tasks.json")],
        [test, test, call("shell", { command: "echo tested twice" })],
        [call("file_delete", { path: "src/b.json" })],
      ],
      {
        answer: ({ options }) =>
          options.some(({ kind }) => kind === "allow_always") ? "allow_always" : "allow_once",
      },
    );
    await session.prompt();
    expect(session.cards.map(({ toolCall }) => toolCall.title)).toEqual([
      "Edit src/app.ts",
      "Create .vscode/tasks.json",
      "Edit .vscode/tasks.json",
      "echo tested",
      "echo tested twice",
      "Delete src/b.json",
    ]);
  });

  it("offers no yes for the session on a command that is risky or could not be checked", async () => {
    const session = await start(
      root,
      [
        [
          call("shell", { command: "node -e 'process.exit(0)'" }),
          call("shell", { command: "echo $(date)" }),
          call("shell", { command: "echo a\u202eb" }),
        ],
      ],
      { answer: () => "reject_once" },
    );
    await session.prompt();
    expect(session.cards).toHaveLength(3);
    for (const { options } of session.cards)
      expect(options.map(({ kind }) => kind)).toEqual(["allow_once", "reject_once"]);
    expect(JSON.stringify(session.cards[2]?.toolCall)).toContain("\\\\u{202e}");
  });

  it("shows a failed command as failed, and masks a key it printed", async () => {
    const key = `sk-ant-api03-${"Ab1".repeat(31)}AA`;
    writeFileSync(path.join(root, "out.log"), `token ${key}\n`);
    const session = await start(root, [[call("shell", { command: "cat out.log; exit 3" })]]);
    await session.prompt();
    expect(session.last("call-1-1")).toMatchObject({ status: "failed" });
    expect(JSON.stringify(session.last("call-1-1")?.["content"])).toContain("(exit code 3)");
    expect(session.toModel()).toContain('"exitCode":3');
    expect(JSON.stringify([session.updates, session.requests])).not.toContain(key);
  });

  it("runs a command after the yes where the system cannot confine it", async () => {
    const session = await start(root, [[call("shell", { command: "echo here > made.txt" })]], {
      backend: { env: { HOME: root, OMEGA_SHELL_CONFINEMENT: "off" } },
    });
    await session.prompt();
    expect(session.cards).toHaveLength(1);
    expect(read("made.txt")).toBe("here\n");
  });

  it("streams the plan as a plan", async () => {
    const todos = [
      { content: "Read the code", status: "completed" },
      { content: "Fix it", status: "in_progress" },
      { content: "Test it", status: "pending" },
    ];
    const session = await start(root, [[call("write_todos", { todos })]], { mode: "plan" });
    await session.prompt();
    expect(session.updates[0]).toEqual({
      sessionUpdate: "plan",
      entries: todos.map((todo) => ({ ...todo, priority: "medium" })),
    });
    expect(session.order).toEqual(["plan", "agent_message_chunk"]);

    // A list that is none goes back to the model alone: the editor has no line for this call to update.
    const broken = await start(root, [[call("write_todos", { todos: "Fix it" })]], {
      mode: "plan",
    });
    await broken.prompt();
    expect(broken.order).toEqual(["agent_message_chunk"]);
    expect(broken.toModel()).toContain("todos");
  });

  it("goes on for more steps than a look around takes", async () => {
    const session = await start(
      root,
      Array.from({ length: 20 }, () => [call("file_read", { path: "src/app.ts" })]),
    );
    expect(await session.prompt()).toBe("end_turn");
    expect(session.requests).toHaveLength(21);
  });

  it("leaves the oldest results out of a long turn, not the newest", async () => {
    writeFileSync(path.join(root, "long.txt"), `${"0123456789 ".repeat(9)}\n`.repeat(380));
    const session = await start(
      root,
      Array.from({ length: 30 }, () => [call("file_read", { path: "long.txt" })]),
    );
    expect(await session.prompt()).toBe("end_turn");
    const results = session.requests
      .at(-1)!
      .messages.filter((message) => message.role === "tool")
      .map((message) => String(message.content));
    expect(results).toHaveLength(30);
    expect(results.join("").length).toBeLessThan(450_000);
    expect(results[0]).toContain("Left out to save room");
    expect(results.at(-1)).toContain("0123456789");
  });

  describe("in a mode that asks less", () => {
    const write = (file: string) => call("file_write", { path: file, content: "new\n" });
    const titles = (session: Awaited<ReturnType<typeof start>>) =>
      session.cards.map(({ toolCall }) => toolCall.title);

    it("writes files without a question in auto-edit, and asks about everything else", async () => {
      const session = await start(
        root,
        [
          [edit, write("src/new.ts"), write(".vscode/tasks.json"), write("app.code-workspace")],
          [
            call("shell", { command: "touch ran.txt" }),
            call("file_delete", { path: "src/new.ts" }),
          ],
        ],
        { mode: "auto-edit", answer: () => "reject_once" },
      );
      await session.prompt();
      expect(read("src/app.ts")).toBe(edited);
      expect(read("src/new.ts")).toBe("new\n");
      expect(titles(session)).toEqual([
        "Create .vscode/tasks.json",
        "Create app.code-workspace",
        "touch ran.txt",
        "Delete src/new.ts",
      ]);
      expect(existsSync(path.join(root, ".vscode"))).toBe(false);
      expect(existsSync(path.join(root, "ran.txt"))).toBe(false);
      expect(session.order.slice(0, 3)).toEqual([
        "tool_call pending",
        "tool_call_update in_progress",
        "tool_call_update completed",
      ]);
    });

    it("asks about nothing in full access but a command that deletes, and opens no protected file", async () => {
      writeFileSync(path.join(root, ".env"), "KEY=old");
      const session = await start(
        root,
        [
          [
            edit,
            write(".vscode/tasks.json"),
            call("shell", { command: "echo $(echo ran) > ran.txt" }),
          ],
          [call("file_delete", { path: ".vscode/tasks.json" }), write(".env")],
          [call("shell", { command: "cat .env" }), call("shell", { command: "sudo ls" })],
          [call("shell", { command: "rm src/app.ts" })],
        ],
        { mode: "full-access", answer: () => "reject_once" },
      );
      await session.prompt();
      expect(read("src/app.ts")).toBe(edited);
      expect(read("ran.txt")).toBe("ran\n");
      expect(existsSync(path.join(root, ".vscode", "tasks.json"))).toBe(false);
      expect(read(".env")).toBe("KEY=old");
      expect(session.toModel()).not.toContain("KEY=old");
      // Where the system cannot hold a command in the folder, `rm` is refused and not even asked about.
      expect(["rm src/app.ts", ""]).toContain(titles(session).join());
    });

    it("takes a new mode at once, in the middle of a turn", async () => {
      const session = await start(
        root,
        [[write("one.txt")], [write("two.txt")], [write("three.txt")], [write("four.txt")]],
        {
          mode: "auto-edit",
          answer: () => "reject_once",
          meanwhile: (nth) =>
            nth === 2
              ? session.setMode("default")
              : nth === 3
                ? session.setMode("read-only")
                : nth === 4
                  ? session.setMode("full-access")
                  : undefined,
        },
      );
      await session.prompt();
      expect(
        ["one", "two", "three", "four"].map((name) => existsSync(path.join(root, `${name}.txt`))),
      ).toEqual([true, false, false, true]);
      expect(titles(session)).toEqual(["Create two.txt"]);
    });

    it("asks in full access where a rule of the host says so", async () => {
      const session = await start(root, [[edit]], {
        mode: "full-access",
        answer: () => "reject_once",
        backend: { toolPolicy: () => ({ decision: "ask" }) } as OmegaAcpBackendOptions,
      });
      await session.prompt();
      expect(titles(session)).toEqual(["Edit src/app.ts"]);
      expect(session.cards[0]?.options.map(({ kind }) => kind)).toEqual([
        "allow_once",
        "reject_once",
      ]);
      expect(read("src/app.ts")).not.toBe(edited);
    });
  });

  describe("on a computer with managed settings", () => {
    const managed = (): Record<string, string> => {
      const file = path.join(base, "managed-settings.json");
      writeFileSync(file, "{}");
      return { HOME: root, OMEGA_MANAGED_SETTINGS_PATH: file };
    };

    it("only reads while nobody gave it their rules", async () => {
      const session = await start(root, [[edit]], { backend: { env: managed() } });
      await session.prompt();
      expect(session.offered()).toEqual(["file_list", "file_read", "grep", "find_files"]);
      expect(session.cards).toEqual([]);
      expect(read("src/app.ts")).not.toBe(edited);
      expect(session.toModel()).toContain("company settings");
    });

    it("holds every call to the rules it was given", async () => {
      const seen: string[] = [];
      const session = await start(
        root,
        [
          [
            call("shell", { command: "touch ran.txt" }),
            call("file_read", { path: "src/app.ts" }),
            edit,
          ],
        ],
        {
          backend: {
            env: managed(),
            toolPolicy: ({ toolName, cwd, mode }) => {
              seen.push(`${toolName} ${cwd === root} ${mode}`);
              if (toolName === "shell") return { decision: "deny", reason: "No commands here." };
              return { decision: toolName === "file_read" ? "ask" : "allow" };
            },
          } as OmegaAcpBackendOptions,
        },
      );
      await session.prompt();
      expect(seen).toEqual([
        "shell true default",
        "file_read true default",
        "edit_file true default",
      ]);
      expect(existsSync(path.join(root, "ran.txt"))).toBe(false);
      expect(session.toModel()).toContain("No commands here.");
      expect(session.cards.map(({ toolCall }) => toolCall.toolCallId)).toEqual([
        "call-1-2",
        "call-1-3",
      ]);
      expect(read("src/app.ts")).toBe(edited);
    });
  });

  it("names the protocol version it speaks, whatever the client asks for", async () => {
    const session = await start(root, []);
    const answer = await session.request("initialize", { protocolVersion: 2 });
    expect(answer.result?.["protocolVersion"]).toBe(1);
  });
});
