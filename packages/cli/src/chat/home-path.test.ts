/** `~/notes.txt` from the model is the person's home folder, in the question and on the disk, and no folder named `~`. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
  type ToolDefinition,
  withBuiltInToolIdentity,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { homePathMiddleware } from "./home-path.js";
import type { ChatConfirmRequest } from "./types.js";

let home: string;
let shop: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-home-path-")));
  shop = path.join(home, "work", "shop");
  mkdirSync(shop, { recursive: true });
  vi.stubEnv("HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("the arguments of a call", () => {
  const tool = (name: string, own = true): ToolDefinition =>
    ({
      name,
      description: name,
      inputSchema: { type: "object" },
      annotations: own ? withBuiltInToolIdentity(name, {}) : {},
      execute: () => Promise.resolve(null),
    }) as unknown as ToolDefinition;
  const after = async (name: string, args: JsonObject, own = true): Promise<unknown> => {
    const middleware = homePathMiddleware([tool(name, own)], shop);
    const call = { id: "c", name, arguments: args } as ToolCall;
    const edit = await middleware.beforeTool!(call, {} as never);
    const says = middleware.editsArguments as (call: ToolCall, context: never) => boolean;
    expect(says(call, {} as never)).toBe(edit !== undefined);
    return edit;
  };

  it.each([
    ["file_write", { path: "~/notes.txt", content: "~/x" }, { path: "notes.txt" }],
    ["file_read", { path: "~" }, { path: "." }],
    ["file_move", { from: "a.txt", to: "~/b.txt" }, { to: "b.txt" }],
    ["file_move", { from: "~/a.txt", to: "~/b.txt" }, { from: "a.txt", to: "b.txt" }],
    ["edit_file", { path: "~/work/shop/../a.js" }, { path: "work/a.js" }],
  ])("%s %j", async (name, args, places) => {
    const real = Object.fromEntries(
      Object.entries(places).map(([key, place]) => [key, path.join(home, place)]),
    );
    expect(await after(name, args as JsonObject)).toEqual({ arguments: { ...args, ...real } });
  });

  it.each([
    [{ path: "notes.txt" }],
    [{ path: "/etc/hosts" }],
    [{ path: "~dev/notes.txt" }],
    [{ path: "a/~/b" }],
    [{ path: "notes~" }],
    [{ path: 7 }],
    [{ content: "~/notes.txt" }],
  ])("leaves %j as it is", async (args) => {
    expect(await after("file_write", args as JsonObject)).toBeUndefined();
  });

  it("leaves a tool from elsewhere alone, also one with a name of Omega's", async () => {
    expect(await after("file_write", { path: "~/notes.txt" }, false)).toBeUndefined();
  });

  it("means the project's own folder when it has one of that name", async () => {
    mkdirSync(path.join(shop, "~"));
    expect(await after("file_write", { path: "~/notes.txt" })).toBeUndefined();
  });
});

/** One call of the model, then its answer. */
class OneCall implements ModelProvider {
  readonly id = "fixture-tools";
  readonly supports = ["text"] as const;
  constructor(private readonly call: ToolCall) {}
  generate(request: ModelRequest): Promise<ModelResponse> {
    const isFirst = !request.messages.some(({ role }) => role === "assistant");
    return Promise.resolve(
      isFirst && (request.tools ?? []).length > 0
        ? { content: "", toolCalls: [this.call] }
        : { content: "done" },
    );
  }
}

describe("in a chat", () => {
  async function write(file: string) {
    const asked: ChatConfirmRequest[] = [];
    let text = "";
    const code = await chatCommand(
      ["--json", "--model", "fixture-tools", "--session", "home-path"],
      {
        stdout: {
          write: (chunk: string) => {
            text += chunk;
            return true;
          },
        },
        isTty: false,
        workspace: shop,
        provider: new OneCall({
          id: "write-1",
          name: "file_write",
          arguments: { path: file, content: "hello\n" },
        } as ToolCall),
        stdin: (async function* () {
          yield "write the file";
          yield "/exit";
        })(),
        confirm: async (request) => {
          asked.push(request);
          return true;
        },
      },
    );
    expect(code).toBe(0);
    return { asked, text };
  }

  it("a file of the project named from the home folder is written there", async () => {
    const { asked } = await write("~/work/shop/src/a.txt");
    expect(asked.map(({ command }) => command)).toEqual([
      `write ${path.join(shop, "src", "a.txt")}`,
    ]);
    expect(readFileSync(path.join(shop, "src", "a.txt"), "utf8")).toBe("hello\n");
    expect(existsSync(path.join(shop, "~"))).toBe(false);
  });

  it("a file elsewhere in the home folder is outside: nobody is asked, and no folder ~ is made", async () => {
    writeFileSync(path.join(home, "notes.txt"), "mine\n");
    const { asked, text } = await write("~/notes.txt");
    expect(asked).toEqual([]);
    expect(text).toContain("lies outside the folder that is open here");
    expect(readFileSync(path.join(home, "notes.txt"), "utf8")).toBe("mine\n");
    expect(existsSync(path.join(shop, "~"))).toBe(false);
  });
});
