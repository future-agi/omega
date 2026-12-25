import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { McpStdioClient } from "./mcp.js";

const SERVER = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize"
    ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "own", version: "1" } } : { tools: [] } }));
});`;

describe.runIf(process.platform === "win32")("the program of an MCP server on Windows", () => {
  const made: string[] = [];
  const folder = (): string => {
    const at = mkdtempSync(path.join(tmpdir(), "omega mcp "));
    made.push(at);
    writeFileSync(path.join(at, "server.cjs"), SERVER);
    copyFileSync(process.execPath, path.join(at, "own-server.exe"));
    writeFileSync(path.join(at, "own-shim.cmd"), `@"${process.execPath}" "%~dp0server.cjs"\r\n`);
    return at;
  };
  const tools = async (
    command: string,
    args: string[],
    cwd: string,
    env: Record<string, string> = {},
  ): Promise<unknown> => {
    const client = new McpStdioClient({ command, args, cwd, env, requestTimeoutMs: 15_000 });
    try {
      return await client.listTools();
    } finally {
      await client.close();
    }
  };
  afterEach(() => {
    for (const at of made.splice(0))
      rmSync(at, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });
  const FROM_PATH = { NoDefaultCurrentDirectoryInExePath: "1" };

  test("a server with a working folder of its own is started there", async () => {
    const at = folder();
    expect(await tools("own-server", ["server.cjs"], at)).toEqual([]);
    expect(await tools("cmd", ["/c", "own-shim"], at)).toEqual([]);
  });

  test("a server is started from PATH, or by the path that is written", async () => {
    const at = folder();
    await expect(tools("own-server", ["server.cjs"], at, FROM_PATH)).rejects.toThrow(
      "own-server was found only inside this project",
    );
    await expect(tools("cmd", ["/c", "own-shim"], at, FROM_PATH)).rejects.toThrow();
    expect(await tools("node", ["server.cjs"], at, FROM_PATH)).toEqual([]);
    expect(await tools(".\\own-server.exe", ["server.cjs"], at, FROM_PATH)).toEqual([]);
  });
});
