import { once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  McpStdioClient,
  createMcpToolServer,
  defineTool,
  serveMcpStdio,
  type JsonObject,
  type McpStdioServer,
} from "./index.js";

/**
 * MCP over standard streams is one JSON message per line, and only "\n" ends a line. JSON allows a "\r" between two
 * tokens and U+2028 and U+2029 inside a string: a reader that ends lines there loses the call. `node:readline` ends
 * a line at a lone "\r" in every Node version and at the other two only in newer ones, so each case has a "\r" too.
 */
const LINE = "\u2028";
const PARAGRAPH = "\u2029";
const SEPARATORS = /[\u2028\u2029]/u;

const echo = defineTool({
  name: "echo",
  description: "Repeats the text.",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  annotations: { readOnlyHint: true },
  execute: (input) => (input as { text: string }).text,
});

const call = (id: number, text: string): string =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "echo", arguments: { text } },
  }).replace(',"id"', ',\r"id"');

const open: McpStdioServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

/** What the server writes for these chunks, once the input has ended. */
async function serve(
  chunks: Iterable<Buffer | string>,
): Promise<{ raw: string; replies: JsonObject[] }> {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = serveMcpStdio(createMcpToolServer({ tools: [echo] }), { input, output });
  open.push(server);
  let raw = "";
  output.setEncoding("utf8").on("data", (chunk: string) => {
    raw += chunk;
  });
  for (const chunk of chunks) if (!input.write(chunk)) await once(input, "drain");
  input.end();
  await server.done;
  await new Promise((resolve) => setImmediate(resolve));
  return {
    raw,
    replies: raw
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as JsonObject),
  };
}

const textOf = (reply: JsonObject | undefined): unknown =>
  ((reply?.result as JsonObject).content as JsonObject[])[0]?.text;
const byteByByte = (text: string): Buffer[] =>
  [...Buffer.from(text)].map((byte) => Buffer.of(byte));

describe("serveMcpStdio: only a newline ends a message", () => {
  const texts = ["plain", `a${LINE}b`, `a${PARAGRAPH}b`, `${LINE}${PARAGRAPH}`, "Zürich 咖啡 🏢"];

  it("answers each call once, in chunks of any size", async () => {
    const lines = texts.map((text, index) => `${call(index, text)}\n`).join("");
    for (const chunks of [[lines], [Buffer.from(lines)], byteByByte(lines)]) {
      const { replies } = await serve(chunks);
      expect(replies.map((reply) => reply.id).sort()).toEqual([0, 1, 2, 3, 4]);
      for (const reply of replies) expect(textOf(reply)).toBe(texts[reply.id as number]);
    }
  });

  it("takes a carriage return before the newline, empty lines, and a last message without a newline", async () => {
    const { replies } = await serve([`${call(1, `a${LINE}`)}\r\n\r\n\n${call(2, PARAGRAPH)}`]);
    expect(replies.map((reply) => [reply.id, textOf(reply)]).sort()).toEqual([
      [1, `a${LINE}`],
      [2, PARAGRAPH],
    ]);
  });

  it("reads one very long message that comes in many chunks", async () => {
    const text = `${"x".repeat(3_000_000)}${LINE}é`;
    const bytes = Buffer.from(`${call(1, text)}\n`);
    const chunks: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += 4_093) chunks.push(bytes.subarray(at, at + 4_093));
    const { replies } = await serve(chunks);
    expect(replies).toHaveLength(1);
    expect(textOf(replies[0]) === text).toBe(true);
  });

  it("answers a broken line with one parse error and goes on", async () => {
    const { replies } = await serve([`{"broken${LINE}\r\n${call(2, "after")}\n`]);
    expect(replies.map((reply) => reply.id)).toEqual([null, 2]);
  });

  it("writes U+2028 and U+2029 as escapes, so that a client which ends lines at them can read the answer", async () => {
    const { raw, replies } = await serve([`${call(1, `a${LINE}b${PARAGRAPH}`)}\n`]);
    expect(SEPARATORS.test(raw)).toBe(false);
    expect(textOf(replies[0])).toBe(`a${LINE}b${PARAGRAPH}`);
  });

  it("stops at close(): the input is paused, has none of the server's listeners left, and no later message is read", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const before = { data: input.listenerCount("data"), end: input.listenerCount("end") };
    const server = serveMcpStdio(createMcpToolServer({ tools: [echo] }), { input, output });
    await server.close();
    await server.done;
    input.write(`${call(1, "late")}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(input.isPaused()).toBe(true);
    expect({ data: input.listenerCount("data"), end: input.listenerCount("end") }).toEqual(before);
    expect(output.read()).toBeNull();
  });
});

describe("McpStdioClient: what it writes", () => {
  it("sends U+2028 and U+2029 as escapes, and reads an answer that holds them", async () => {
    // Answers a call with whether the line it got held one of the two characters, and with the text it read.
    const server = `
      let rest = "";
      process.stdin.setEncoding("utf8").on("data", (chunk) => {
        const lines = (rest + chunk).split("\\n");
        rest = lines.pop();
        for (const line of lines) {
          const { id, method, params } = JSON.parse(line);
          if (id === undefined) continue;
          const result = method === "initialize"
            ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } }
            : { content: [{ type: "text", text: params.arguments.text }], isError: /[\\u2028\\u2029]/u.test(line) };
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
        }
      });`;
    const client = new McpStdioClient({
      command: process.execPath,
      args: ["-e", server],
      timeoutMs: 20_000,
    });
    try {
      expect(await client.callTool("echo", { text: `a${LINE}b${PARAGRAPH}` })).toMatchObject({
        content: [{ type: "text", text: `a${LINE}b${PARAGRAPH}` }],
        isError: false,
      });
    } finally {
      await client.close();
    }
  });
});
