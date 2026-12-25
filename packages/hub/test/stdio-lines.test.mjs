// The small MCP servers and clients people copy from the Hub and the examples: only "\n" ends a message. JSON allows
// a "\r" between two tokens and U+2028 and U+2029 inside a string. node:readline cuts a line at the first in every Node
// version and at the other two in newer ones, so each message here has all three.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./helpers.mjs";

const TEXT = "one\u2028two\u2029three";

const SERVERS = [
  ["packages/hub/template/mcp/server.mjs", "greet", "name", `Hello, ${TEXT}.`],
  ["packages/hub/template/plugin/plugin/server.mjs", "greet", "name", `Hello, ${TEXT}.`],
  ["hub/notes-plugin/plugin/notes-server.mjs", "add_note", "text", "saved note 1"],
  ["hub/mcp-notes-agent/notes-server.mjs", "add_note", "text", "saved note 1"],
  ["examples/cookbook/16-mcp-notes-agent/notes-server.mjs", "add_note", "text", "saved note 1"],
  ["examples/docs/chat/ch2/tracker/tracker-server.ts", "no_such_tool", "text", undefined],
];

for (const [file, name, key, expected] of SERVERS) {
  test(`${file} answers a message with line separators in it`, async () => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, file)], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { PATH: process.env.PATH ?? "" },
    });
    child.stdin.on("error", () => {}); // a server that stopped at a broken line
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      out += chunk;
    });
    const message = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: { [key]: TEXT } },
    }).replace(',"id"', ',\r"id"');
    // The first chunk ends inside U+2028; the last message has no newline.
    const bytes = Buffer.from(
      `${message}\r\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}`,
    );
    const cut = bytes.indexOf(0xe2) + 1;
    child.stdin.write(bytes.subarray(0, cut));
    await new Promise((resolve) => setTimeout(resolve, 50));
    child.stdin.end(bytes.subarray(cut));
    await new Promise((resolve) => child.on("close", resolve));
    const replies = out
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      replies.map((reply) => reply.id),
      [1, 2],
    );
    if (expected === undefined) assert.equal(replies[0].error.code, -32602);
    else assert.equal(replies[0].result.content[0].text, expected);
    assert.ok(replies[1].result.tools.length > 0);
  });
}

for (const template of ["mcp", "plugin"]) {
  test(`the ${template} template's client reads an answer with line separators in it`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-hub-lines-"));
    try {
      const server = path.join(dir, "server.mjs");
      writeFileSync(
        server,
        `
        setTimeout(() => process.exit(), 10_000); // a client that fails to read an answer does not stop this server
        let rest = "";
        process.stdin.setEncoding("utf8").on("data", (chunk) => {
          const lines = (rest + chunk).split("\\n");
          rest = lines.pop();
          for (const line of lines) {
            const { id, method } = JSON.parse(line);
            const result = method === "tools/list" ? { tools: [{ name: "greet" }] } : { content: [{ type: "text", text: ${JSON.stringify(TEXT)} }] };
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }).replace(',"id"', ',\\r"id"') + "\\n");
          }
        });`,
      );
      const { callServer } = await import(
        pathToFileURL(path.join(REPO_ROOT, "packages/hub/template", template, "main.ts")).href
      );
      assert.deepEqual(await callServer(pathToFileURL(server)), { tools: ["greet"], text: TEXT });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
