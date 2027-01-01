/**
 * Cookbook 81: Remote Streamable HTTP MCP client (battle.training) behind a default-deny tool allowlist.
 *
 * Keyless and deterministic by default (uses an in-process mock Streamable HTTP MCP server).
 * Pass `--live` to query https://api.battle.training/mcp directly.
 *
 *     node examples/cookbook/81-battle-training-mcp/index.mjs
 *     node --test examples/cookbook/81-battle-training-mcp/index.test.mjs
 */
import http from "node:http";
import { fileURLToPath } from "node:url";

export const BATTLE_TRAINING_MCP_URL = "https://api.battle.training/mcp";
export const MCP_PROTOCOL_VERSION = "2025-06-18";

export const READ_ONLY_ALLOWLIST = new Set([
  "battle_list_seasons",
  "battle_get_leaderboard",
  "battle_get_bot",
]);

export function parseStreamablePayload(rawText, contentType = "") {
  const text = rawText.trim();
  if (!text) {
    throw new Error("Empty MCP response");
  }
  if (contentType.includes("text/event-stream") || text.startsWith("event:") || text.startsWith("data:")) {
    const frames = text
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0 && line !== "[DONE]");
    if (frames.length === 0) {
      throw new Error("No SSE data frames in MCP response");
    }
    return JSON.parse(frames[frames.length - 1]);
  }
  return JSON.parse(text);
}

export class StreamableHttpMcpClient {
  constructor(url, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
    this.url = url;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sessionId = null;
    this.seq = 0;
  }

  async rpc(method, params = {}) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.seq, method, params }),
        signal: controller.signal,
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) {
        this.sessionId = sid;
      }
      const body = await res.text();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} on ${method}: ${body.slice(0, 160)}`);
      }
      const msg = parseStreamablePayload(body, res.headers.get("content-type") ?? "");
      if (msg.error) {
        throw new Error(`RPC error ${msg.error.code}: ${msg.error.message}`);
      }
      return msg.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize() {
    return this.rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "omega-cookbook-81", version: "1.0.0" },
    });
  }

  async listTools() {
    const res = await this.rpc("tools/list", {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args = {}) {
    return this.rpc("tools/call", { name, arguments: args });
  }
}

export class ToolPolicyDeniedError extends Error {
  constructor(toolName, reason) {
    super(`Tool '${toolName}' blocked by policy: ${reason}`);
    this.name = "ToolPolicyDeniedError";
    this.toolName = toolName;
    this.reason = reason;
  }
}

/**
 * Default-deny proxy around a remote MCP client.
 * Read-only tools in `allowlist` pass automatically; all other tools require `approver(tool, args)`.
 */
export class GuardedMcpProxy {
  constructor(client, { allowlist = READ_ONLY_ALLOWLIST, approver = null } = {}) {
    this.client = client;
    this.allowlist = new Set(allowlist);
    this.approver = approver;
    this.auditLog = [];
  }

  async listAllowedTools() {
    const tools = await this.client.listTools();
    return tools.filter((t) => this.allowlist.has(t.name));
  }

  async invoke(toolName, args = {}) {
    const isAllowlisted = this.allowlist.has(toolName);
    if (!isAllowlisted) {
      if (typeof this.approver !== "function") {
        this.auditLog.push({ toolName, decision: "denied", reason: "not_in_allowlist" });
        throw new ToolPolicyDeniedError(toolName, "not_in_allowlist");
      }
      const approved = await this.approver(toolName, args);
      if (!approved) {
        this.auditLog.push({ toolName, decision: "denied", reason: "approver_rejected" });
        throw new ToolPolicyDeniedError(toolName, "approver_rejected");
      }
    }
    const result = await this.client.callTool(toolName, args);
    this.auditLog.push({ toolName, decision: isAllowlisted ? "allowed" : "approved" });
    return result;
  }
}

export function startMockBattleTrainingServer({ sse = true } = {}) {
  const mockTools = [
    { name: "battle_list_seasons", description: "List active and archived seasons" },
    { name: "battle_get_leaderboard", description: "Read season leaderboard standings" },
    { name: "battle_get_bot", description: "Read bot metadata and Elo rating" },
    { name: "battle_submit_bot", description: "Upload a new bot version (mutating)" },
  ];

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === "initialize") {
        result = { protocolVersion: MCP_PROTOCOL_VERSION, serverInfo: { name: "battle.training-mock", version: "1.0.0" } };
      } else if (msg.method === "tools/list") {
        result = { tools: mockTools };
      } else if (msg.method === "tools/call") {
        const name = msg.params?.name;
        if (name === "battle_get_leaderboard") {
          result = {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  season: 3,
                  standings: [
                    { rank: 1, name: "vanguard-bot", rating: 1236, sets: 104 },
                    { rank: 2, name: "house-starter", rating: 860, sets: 250 },
                  ],
                }),
              },
            ],
          };
        } else {
          result = { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }] };
        }
      }
      const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
      if (sse) {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "bt-mock-sess" });
        res.end(`event: message\ndata: ${payload}\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "bt-mock-sess" });
        res.end(payload);
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/mcp` });
    });
  });
}

export async function runBattleTrainingRecipe({ live = false } = {}) {
  if (live) {
    const client = new StreamableHttpMcpClient(BATTLE_TRAINING_MCP_URL);
    const init = await client.initialize();
    const allTools = await client.listTools();
    return { mode: "live", server: init?.serverInfo?.name ?? "battle.training", totalTools: allTools.length };
  }

  const mock = await startMockBattleTrainingServer({ sse: true });
  try {
    const client = new StreamableHttpMcpClient(mock.url);
    await client.initialize();
    const allTools = await client.listTools();
    const proxy = new GuardedMcpProxy(client);
    const allowedTools = await proxy.listAllowedTools();
    const lbResult = await proxy.invoke("battle_get_leaderboard", { season: 3 });
    const leaderboard = JSON.parse(lbResult.content[0].text);

    let blockedMutating = false;
    try {
      await proxy.invoke("battle_submit_bot", { code: "export default {}" });
    } catch (err) {
      blockedMutating = err instanceof ToolPolicyDeniedError;
    }

    return {
      mode: "keyless",
      totalTools: allTools.length,
      allowedTools: allowedTools.map((t) => t.name),
      topBot: leaderboard.standings[0].name,
      blockedMutating,
      auditEvents: proxy.auditLog.length,
    };
  } finally {
    mock.server.close();
  }
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  const live = process.argv.includes("--live");
  runBattleTrainingRecipe({ live })
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
