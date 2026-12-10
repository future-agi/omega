/**
 * @module docs-mcp/test-client
 *
 * A minimal MCP stdio client for the tests (server.test.mjs, mcp-configs.test.mjs): start a
 * command, send JSON-RPC lines, match replies by id. Every stdout line must be JSON-RPC; anything
 * else is recorded in `stray`, so a test can prove the server never writes logs to the wire.
 */

import { spawn } from "node:child_process";

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, timeoutMs?: number }} [options]
 */
export function startClient(command, args, { env = process.env, cwd, timeoutMs = 60_000 } = {}) {
  const child = spawn(command, args, { cwd, env: { ...env, NODE_NO_WARNINGS: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  const stray = [];
  const received = [];
  let stderr = "";
  let buffer = "";
  let nextId = 1;
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        stray.push(line);
        continue;
      }
      received.push(message);
      const key = Array.isArray(message) ? "batch" : message.id;
      const resolve = waiting.get(key);
      if (resolve) {
        waiting.delete(key);
        resolve(message);
      }
    }
  });

  /** Write one raw line. */
  function sendLine(line) {
    child.stdin.write(`${line}\n`);
  }

  /** Send a request and resolve to the whole reply (`{ result }` or `{ error }`). */
  function request(method, params, id = nextId++) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply to ${method} (id ${id}) within ${timeoutMs} ms; stderr:\n${stderr}`)), timeoutMs);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      sendLine(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }));
    });
  }

  /** Wait for the reply with this id to a line sent by hand. */
  function replyTo(id) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply with id ${String(id)}`)), timeoutMs);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  /** Send a notification (no reply expected). */
  function notify(method, params) {
    sendLine(JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }));
  }

  /** initialize + notifications/initialized; resolves to the initialize result. */
  async function initialize(protocolVersion = "2025-06-18") {
    const reply = await request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "omega-docs-test", version: "1.0.0" } });
    if (reply.error) throw new Error(`initialize failed: ${JSON.stringify(reply.error)}`);
    notify("notifications/initialized", {});
    return reply.result;
  }

  /** tools/call; resolves to the result (`{ content, structuredContent?, isError }`). */
  async function callTool(name, args = {}) {
    const reply = await request("tools/call", { name, arguments: args });
    if (reply.error) throw new Error(`tools/call ${name}: ${JSON.stringify(reply.error)}`);
    return reply.result;
  }

  /** Close stdin and wait for the process to exit. */
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    const result = await exited;
    clearTimeout(timer);
    return result;
  }

  return { child, request, notify, sendLine, replyTo, initialize, callTool, close, stray, received, get stderr() { return stderr; } };
}
