// The source of a tiny stdio MCP server, run with `node -e`, for the MCP page's handshake example.
// It answers `initialize` and `tools/list`, and writes every request it receives to its stderr, so
// the client's `stderr` option can show what the client sent.
export const RECORDING_SERVER = `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  process.stderr.write(JSON.stringify({ method: message.method, params: message.params }) + "\\n");
  if (message.id === undefined) return;
  const result = message.method === "initialize"
    ? { protocolVersion: message.params.protocolVersion, capabilities: {}, serverInfo: { name: "rec" } }
    : { tools: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
});
`;

export async function main() {
  return RECORDING_SERVER.length;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
