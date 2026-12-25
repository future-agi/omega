// McpStdioClientOptions: `requestTimeoutMs` bounds each request; `stderr` shows why a server that
// failed to start went away; text that a server prints to stdout is left out and reaches `onLog`.
import { McpStdioClient } from "@omega/core";
import { RECORDING_SERVER } from "../../recording-server.ts";

async function listOrError(client: McpStdioClient): Promise<string> {
  try {
    return `${(await client.listTools()).length} tools`;
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.close();
  }
}

export async function main() {
  const silent = new McpStdioClient({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"], // (1)
    requestTimeoutMs: 300
  });

  const stderr: string[] = [];
  const broken = new McpStdioClient({
    command: process.execPath,
    args: ["no-such-server.mjs"], // (2)
    stderr: (chunk) => stderr.push(chunk)
  });

  const printed: string[] = [];
  const chatty = new McpStdioClient({
    command: process.execPath,
    args: ["-e", `console.log("notes server ready"); ${RECORDING_SERVER}`], // (3)
    onLog: ({ logger, data }) => { if (logger === "stdout") printed.push(String(data)); }
  });

  return {
    silent: await listOrError(silent),
    broken: await listOrError(broken),
    brokenStderr: stderr.join(""),
    chatty: await listOrError(chatty),
    printed: printed.join("\n")
  };
}

if (process.argv[1] === import.meta.filename) {
  const { silent, broken, brokenStderr, chatty, printed } = await main();
  const firstError = brokenStderr.split("\n").find((line) => line.startsWith("Error:"));
  console.log(`silent server: ${silent}`);
  console.log(`broken server: ${broken}`);
  console.log(`its stderr: ${firstError?.split(" '")[0]}`);
  console.log(`chatty server: ${chatty}, printed "${printed}"`);
}
