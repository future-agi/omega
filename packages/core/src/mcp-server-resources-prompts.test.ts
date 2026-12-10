import { describe, expect, it } from "vitest";
import { createMcpToolServer, type McpServedPrompt, type McpServedResource } from "./mcp-server.js";
import type { JsonObject, JsonValue } from "./types.js";

const textResource: McpServedResource = {
  uri: "omega://documents/guide",
  name: "Guide",
  description: "A short guide.",
  mimeType: "text/plain",
  read: async () => "Start here."
};
const objectResource: McpServedResource = {
  uri: "omega://documents/note",
  name: "Note",
  read: async () => ({ text: "A note." })
};
const blobResource: McpServedResource = {
  uri: "omega://documents/image",
  name: "Image",
  mimeType: "image/png",
  read: async () => ({ blob: "aW1hZ2U=" })
};
const greetPrompt: McpServedPrompt = {
  name: "greet",
  description: "A greeting template.",
  arguments: [
    { name: "name", description: "Who to greet.", required: true },
    { name: "tone", required: false }
  ],
  get: async (args) => ({
    description: "A greeting.",
    messages: [
      { role: "user", content: { type: "text", text: `Greet ${args.name} in a ${args.tone ?? "friendly"} tone.` } },
      { role: "assistant", content: { type: "text", text: `Hello, ${args.name}!` } }
    ]
  })
};
const barePrompt: McpServedPrompt = {
  name: "start",
  get: async () => ({ messages: [{ role: "user", content: { type: "text", text: "Start." } }] })
};

function request(method: string, params?: JsonValue): JsonObject {
  return { jsonrpc: "2.0", id: 1, method, ...(params !== undefined ? { params } : {}) };
}
function result(value: JsonObject): JsonObject {
  return { jsonrpc: "2.0", id: 1, result: value };
}
function error(code: number, message: string): JsonObject {
  return { jsonrpc: "2.0", id: 1, error: { code, message } };
}

// Calls are in-process only; the parent executes this file in its cloud proof.
describe("MCP server resources and prompts", () => {
  it("advertises resources and prompts capabilities only when configured", async () => {
    const tools = { listChanged: false };
    for (const [resources, prompts, capabilities] of [
      [undefined, undefined, { tools }],
      [[], [], { tools }],
      [[textResource], [], { tools, resources: { listChanged: false } }],
      [[], [greetPrompt], { tools, prompts: { listChanged: false } }],
      [[textResource], [greetPrompt], { tools, resources: { listChanged: false }, prompts: { listChanged: false } }]
    ] as const) {
      const server = createMcpToolServer({
        tools: [],
        ...(resources !== undefined ? { resources } : {}),
        ...(prompts !== undefined ? { prompts } : {})
      });
      expect(await server.handle(request("initialize"))).toEqual(result({
        protocolVersion: "2025-11-25",
        capabilities,
        serverInfo: { name: "omega", version: "0.0.1" }
      }));
    }
  });

  it("lists resources without their read function", async () => {
    const server = createMcpToolServer({ tools: [], resources: [textResource, objectResource, blobResource] });
    expect(await server.handle(request("resources/list"))).toEqual(result({ resources: [
      { uri: textResource.uri, name: "Guide", description: "A short guide.", mimeType: "text/plain" },
      { uri: objectResource.uri, name: "Note" },
      { uri: blobResource.uri, name: "Image", mimeType: "image/png" }
    ] }));
  });

  it("reads a text resource and a blob resource", async () => {
    const server = createMcpToolServer({ tools: [], resources: [textResource, objectResource, blobResource] });
    expect(await server.handle(request("resources/read", { uri: textResource.uri }))).toEqual(result({
      contents: [{ uri: textResource.uri, mimeType: "text/plain", text: "Start here." }]
    }));
    expect(await server.handle(request("resources/read", { uri: objectResource.uri }))).toEqual(result({
      contents: [{ uri: objectResource.uri, text: "A note." }]
    }));
    expect(await server.handle(request("resources/read", { uri: blobResource.uri }))).toEqual(result({
      contents: [{ uri: blobResource.uri, mimeType: "image/png", blob: "aW1hZ2U=" }]
    }));
  });

  it("answers -32002 for an unknown resource uri", async () => {
    const server = createMcpToolServer({ tools: [], resources: [textResource] });
    for (const uri of ["omega://missing", "toString", "__proto__"]) {
      expect(await server.handle(request("resources/read", { uri }))).toEqual(error(-32002, `Resource not found: ${uri}`));
    }
  });

  it("lists prompts with their arguments", async () => {
    const server = createMcpToolServer({ tools: [], prompts: [greetPrompt, barePrompt] });
    expect(await server.handle(request("prompts/list"))).toEqual(result({ prompts: [
      { name: "greet", description: "A greeting template.", arguments: [
        { name: "name", description: "Who to greet.", required: true },
        { name: "tone", required: false }
      ] },
      { name: "start" }
    ] }));
  });

  it("gets a prompt with its arguments", async () => {
    const server = createMcpToolServer({ tools: [], prompts: [greetPrompt, barePrompt] });
    expect(await server.handle(request("prompts/get", { name: "greet", arguments: { name: "Reader", tone: "calm" } }))).toEqual(result({
      description: "A greeting.",
      messages: [
        { role: "user", content: { type: "text", text: "Greet Reader in a calm tone." } },
        { role: "assistant", content: { type: "text", text: "Hello, Reader!" } }
      ]
    }));
    expect(await server.handle(request("prompts/get", { name: "start" }))).toEqual(result({
      messages: [{ role: "user", content: { type: "text", text: "Start." } }]
    }));
  });

  it("refuses a prompt with a missing required argument or a non-string argument", async () => {
    let calls = 0;
    const server = createMcpToolServer({ tools: [], prompts: [{
      ...greetPrompt,
      get: async (args) => { calls++; return greetPrompt.get(args); }
    }] });
    for (const params of [{ name: "greet" }, { name: "greet", arguments: {} }]) {
      expect(await server.handle(request("prompts/get", params))).toMatchObject({ error: { code: -32602, message: expect.stringContaining("name") } });
    }
    for (const args of [null, [], "Reader", 1, { name: 1 }, { name: "Reader", tone: false }, { name: "Reader", extra: {} }]) {
      expect(await server.handle(request("prompts/get", { name: "greet", arguments: args }))).toMatchObject({ error: { code: -32602 } });
    }
    expect(calls).toBe(0);
    expect(await server.handle(request("prompts/get", { name: "greet", arguments: { name: "" } }))).toHaveProperty("result");
    expect(calls).toBe(1);
  });

  it("hides a throwing read or get behind a fixed internal error message", async () => {
    const server = createMcpToolServer({
      tools: [],
      resources: [{ ...textResource, read: async () => { throw new Error("private callback details"); } }],
      prompts: [{ ...barePrompt, get: () => { throw new Error("private callback details"); } }]
    });
    expect(await server.handle(request("resources/read", { uri: textResource.uri }))).toEqual(error(-32603, "Resource read failed."));
    expect(await server.handle(request("prompts/get", { name: "start" }))).toEqual(error(-32603, "Prompt get failed."));
  });

  it("keeps resources/* and prompts/* method-not-found when none are configured", async () => {
    for (const options of [{ tools: [] }, { tools: [], resources: [], prompts: [] }]) {
      const server = createMcpToolServer(options);
      for (const method of ["resources/list", "resources/read", "prompts/list", "prompts/get"]) {
        expect(await server.handle(request(method))).toEqual(error(-32601, `Method not found: ${method}`));
      }
    }
    const resourcesOnly = createMcpToolServer({ tools: [], resources: [textResource] });
    const promptsOnly = createMcpToolServer({ tools: [], prompts: [barePrompt] });
    expect(await resourcesOnly.handle(request("prompts/list"))).toEqual(error(-32601, "Method not found: prompts/list"));
    expect(await promptsOnly.handle(request("resources/list"))).toEqual(error(-32601, "Method not found: resources/list"));
  });

  it("rejects duplicate resource uris and duplicate prompt names at creation", () => {
    expect(() => createMcpToolServer({ tools: [], resources: [textResource, { ...textResource, name: "Other" }] })).toThrow(textResource.uri);
    expect(() => createMcpToolServer({ tools: [], prompts: [greetPrompt, { ...greetPrompt }] })).toThrow("greet");
    expect(() => createMcpToolServer({ tools: [], prompts: [{
      ...greetPrompt, arguments: [{ name: "name" }, { name: "name" }]
    }] })).toThrow("name");
    expect(() => createMcpToolServer({ tools: [], prompts: [greetPrompt, { ...greetPrompt, name: "other" }] })).not.toThrow();
  });

  it("passes the request AbortSignal to read and get", async () => {
    const signal = new AbortController().signal;
    const received: (AbortSignal | undefined)[] = [];
    const server = createMcpToolServer({
      tools: [],
      resources: [{ ...textResource, read: async (value) => { received.push(value); return "read"; } }],
      prompts: [{ ...barePrompt, get: async (_args, value) => { received.push(value); return { messages: [] }; } }]
    });
    await server.handle(request("resources/read", { uri: textResource.uri }), signal);
    await server.handle(request("prompts/get", { name: "start" }), signal);
    expect(received).toEqual([signal, signal]);
  });

  it("validates resource uris and prompt names as own string parameters", async () => {
    const server = createMcpToolServer({ tools: [], resources: [textResource], prompts: [greetPrompt] });
    for (const params of [undefined, null, [], {}, { uri: 1 }, Object.create({ uri: textResource.uri }) as JsonObject]) {
      expect(await server.handle(request("resources/read", params))).toMatchObject({ error: { code: -32602 } });
    }
    for (const params of [undefined, null, [], {}, { name: 1 }, Object.create({ name: "greet" }) as JsonObject]) {
      expect(await server.handle(request("prompts/get", params))).toMatchObject({ error: { code: -32602 } });
    }
    for (const name of ["missing", "toString", "__proto__"]) {
      expect(await server.handle(request("prompts/get", { name }))).toEqual(error(-32602, `Prompt not found: ${name}`));
    }
  });

  it("uses only own prompt arguments and does not forward inherited values", async () => {
    let received: Readonly<Record<string, string>> | undefined;
    const server = createMcpToolServer({ tools: [], prompts: [{
      ...greetPrompt, get: async (args) => { received = args; return { messages: [] }; }
    }] });
    const inheritedParams = Object.assign(Object.create({ arguments: { name: "Inherited" } }) as JsonObject, { name: "greet" });
    const inheritedArguments = Object.create({ name: "Inherited" }) as JsonObject;
    expect(await server.handle(request("prompts/get", inheritedParams))).toMatchObject({ error: { code: -32602 } });
    expect(await server.handle(request("prompts/get", { name: "greet", arguments: inheritedArguments }))).toMatchObject({ error: { code: -32602 } });
    const ownArguments = Object.assign(Object.create({ tone: "inherited" }) as JsonObject, { name: "Reader" });
    expect(await server.handle(request("prompts/get", { name: "greet", arguments: ownArguments }))).toEqual(result({ messages: [] }));
    expect(received).toEqual({ name: "Reader" });
    expect(received?.tone).toBeUndefined();
  });
});
