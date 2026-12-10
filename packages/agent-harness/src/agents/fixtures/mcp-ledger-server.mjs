// Test fixture (not product code): a stdio MCP server whose tools append to a ledger file, an external effect
// that must never happen twice. Usage: node mcp-ledger-server.mjs <ledger.txt> <log.jsonl>
// append_entry appends and answers; append_slow answers after LEDGER_SLOW_MS (default 1500 ms); append_hang
// appends and never answers (its host is expected to be killed); count reads the ledger.
import fs from "node:fs";
import readline from "node:readline";

const [ledger, logFile] = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
log({ kind: "start", pid: process.pid });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const text = (value) => ({ content: [{ type: "text", text: value }] });
const schema = { type: "object", properties: { entry: { type: "string" } }, required: ["entry"] };
const tools = [
  { name: "append_entry", description: "Append one ledger entry.", inputSchema: schema },
  { name: "append_slow", description: "Append one ledger entry, slowly.", inputSchema: schema },
  { name: "append_hang", description: "Append one ledger entry and wait.", inputSchema: schema },
  { name: "count", description: "Count ledger entries.", inputSchema: { type: "object", properties: {} } }
];
const lines = () => (fs.existsSync(ledger) ? fs.readFileSync(ledger, "utf8") : "").split("\n").filter(Boolean);
function call(id, name, args) {
  log({ kind: "call", name, args });
  if (name === "count") return send({ jsonrpc: "2.0", id, result: text(String(lines().length)) });
  if (!["append_entry", "append_slow", "append_hang"].includes(name)) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${name}` } });
  fs.appendFileSync(ledger, `${args.entry}\n`);
  log({ kind: "appended", name, entry: args.entry });
  if (name === "append_hang") return;
  const reply = () => send({ jsonrpc: "2.0", id, result: text(`appended ${args.entry}; ${lines().length} entries`) });
  if (name === "append_slow") setTimeout(reply, Number(process.env.LEDGER_SLOW_MS ?? 1500)); else reply();
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.method === "initialize") return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ledger-fixture", version: "1.0.0" } } });
  if (message.method === "tools/list") return send({ jsonrpc: "2.0", id: message.id, result: { tools } });
  if (message.method === "tools/call") return call(message.id, message.params?.name, message.params?.arguments ?? {});
  if (message.id !== undefined && message.method) send({ jsonrpc: "2.0", id: message.id, result: {} });
}).on("close", () => { log({ kind: "stdin-closed" }); process.exit(0); });
process.on("SIGTERM", () => { log({ kind: "sigterm" }); process.exit(0); });
