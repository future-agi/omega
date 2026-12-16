import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpStdioClient, type McpCallToolResult } from "./mcp.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

interface RpcRequest {
  id?: number;
  method: string;
}

/** Real Node streams, but no child process: each write is a controlled transport chunk. */
function server(result: McpCallToolResult, chunks: (response: Buffer) => Buffer[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const request = JSON.parse(chunk.toString("utf8")) as RpcRequest;
      if (request.id !== undefined) {
        const response = Buffer.from(`${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: request.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
            : result
        })}\n`);
        // Let the stream enter flowing mode before writing; never use a timing sleep.
        queueMicrotask(() => {
          for (const part of request.method === "initialize" ? [response] : chunks(response)) {
            stdout.write(part);
          }
        });
      }
      callback();
    }
  });
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => {
      child.emit("exit", 0, null);
      return true;
    })
  });
  spawnMock.mockReturnValueOnce(child);
  return child;
}

afterEach(() => spawnMock.mockReset());

describe("W4-P2 MCP stdio UTF-8 framing", () => {
  const splits: Array<[string, number]> = [
    ["é", 1], ["雪", 1], ["雪", 2], ["🙂", 1], ["🙂", 2], ["🙂", 3]
  ];

  it.each(splits)("preserves %s when its UTF-8 sequence is split after byte %i", async (character, offset) => {
    const result = { content: [{ type: "text", text: `before:${character}:after` }] };
    server(result, (response) => {
      const cut = response.indexOf(Buffer.from(character)) + offset;
      return [response.subarray(0, cut), response.subarray(cut)];
    });
    const client = new McpStdioClient({ command: "synthetic-mcp", requestTimeoutMs: 10_000 });
    try {
      // BASE returns replacement characters inside a successfully parsed result.
      await expect(client.callTool("read", {})).resolves.toEqual(result);
    } finally {
      await client.close();
    }
  });

  it("preserves multibyte content with one byte per chunk across successive replies", async () => {
    const result = { content: [{ type: "text", text: "café 雪 🙂" }] };
    server(result, (response) => Array.from(response, (byte) => Buffer.from([byte])));
    const client = new McpStdioClient({ command: "synthetic-mcp", requestTimeoutMs: 10_000 });
    try {
      await expect(client.callTool("first", {})).resolves.toEqual(result);
      await expect(client.callTool("second", {})).resolves.toEqual(result);
    } finally {
      await client.close();
    }
  });

  it("starts a fresh decoder after closing a child with an incomplete UTF-8 tail", async () => {
    const first = { content: [{ type: "text", text: "first" }] };
    server(first, (response) => [response, Buffer.from([0xc3])]);
    const second = { content: [{ type: "text", text: "café" }] };
    server(second, (response) => {
      const cut = response.indexOf(Buffer.from("é")) + 1;
      return [response.subarray(0, cut), response.subarray(cut)];
    });
    const client = new McpStdioClient({ command: "synthetic-mcp", requestTimeoutMs: 10_000 });
    try {
      await expect(client.callTool("first", {})).resolves.toEqual(first);
      await client.close();
      await expect(client.callTool("second", {})).resolves.toEqual(second);
      expect(spawnMock).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
    }
  });

  it("keeps unsplit Unicode, ASCII and adjacent JSON-RPC line framing intact", async () => {
    const result = { content: [{ type: "text", text: "ASCII and café" }] };
    server(result, (response) => [Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n'),
      response
    ])]);
    const client = new McpStdioClient({ command: "synthetic-mcp", requestTimeoutMs: 10_000 });
    try {
      await expect(client.callTool("read", {})).resolves.toEqual(result);
    } finally {
      await client.close();
    }
  });
});
