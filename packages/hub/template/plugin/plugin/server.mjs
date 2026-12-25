// A minimal MCP server over stdio (newline-delimited JSON-RPC) with one tool, `greet`.

const TOOLS = [{ name: "greet", description: "Greet someone by name.", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }];

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function answer(line) {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "greeter", version: "1.0.0" } });
  else if (message.method === "tools/list") reply(message.id, { tools: TOOLS });
  else if (message.method === "tools/call") reply(message.id, { content: [{ type: "text", text: `Hello, ${message.params?.arguments?.name ?? "there"}.` }] });
  else process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } })}\n`);
}

// Only "\n" ends a message. node:readline would also cut one at U+2028 and U+2029, which JSON allows in a string.
let rest = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop();
  for (const line of lines) if (line.trim() !== "") answer(line);
}).on("end", () => {
  if (rest.trim() !== "") answer(rest);
});
