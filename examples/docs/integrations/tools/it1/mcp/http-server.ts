// A small MCP server over Streamable HTTP on 127.0.0.1, for the MCP page's HTTP examples. It keeps
// notes in memory, answers each JSON-RPC request with a JSON body (or an event stream when
// `sse` is set), hands out a session id on `initialize`, and records every request it receives so
// a test can check what the client sent. With `tools`, it offers other tools and stands in for
// another server, such as GitHub's.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedHttpRequest {
  readonly headers: IncomingHttpHeaders;
  readonly body: { readonly method?: string; readonly id?: number; readonly params?: Record<string, unknown> };
}

export interface NotesHttpServer {
  readonly url: string;
  readonly requests: RecordedHttpRequest[];
  close(): Promise<void>;
}

/** A tool the server offers in place of the notes tools, and what a call to it returns. */
export interface StandInTool {
  readonly name: string;
  readonly description: string;
  readonly annotations?: Record<string, unknown>;
  readonly inputSchema: Record<string, unknown>;
  /** Returned as `structuredContent`, and as JSON text, when the tool is called. */
  readonly reply?: unknown;
}

export interface NotesHttpServerOptions {
  /** Answer requests with `text/event-stream` instead of `application/json`. */
  readonly sse?: boolean;
  /** Wait this long before answering `tools/list`. */
  readonly delayMs?: number;
  /** Pad each tool description to this many characters. */
  readonly descriptionChars?: number;
  /** Answer 401 unless the request carries `Authorization: Bearer <requireToken>`. */
  readonly requireToken?: string;
  /** Offer these tools instead of the notes tools, to stand in for another server. */
  readonly tools?: readonly StandInTool[];
}

const SESSION = "session-7f3a";

export async function startNotesHttpServer(options: NotesHttpServerOptions = {}): Promise<NotesHttpServer> {
  const notes: string[] = [];
  const requests: RecordedHttpRequest[] = [];
  const pad = (text: string) => text.padEnd(options.descriptionChars ?? 0, ".");
  const tools = [
    { name: "add_note", description: pad("Save a short note."), annotations: { destructiveHint: true },
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
    { name: "list_notes", description: pad("List every saved note."), annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: {} } }
  ];
  const result = (method: string, params: Record<string, unknown>): unknown => {
    if (method === "initialize") {
      return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "notes-http", version: "1.0.0" } };
    }
    if (options.tools !== undefined && (method === "tools/list" || method === "tools/call")) {
      if (method === "tools/list") return { tools: options.tools.map(({ reply: _reply, ...tool }) => tool) };
      const tool = options.tools.find((candidate) => candidate.name === params.name);
      const reply = tool?.reply ?? {};
      return tool === undefined ? undefined : { content: [{ type: "text", text: JSON.stringify(reply) }], structuredContent: reply };
    }
    if (method === "tools/list") return { tools };
    if (method === "tools/call" && params.name === "add_note") {
      notes.push(String((params.arguments as Record<string, unknown>).text));
      return { content: [{ type: "text", text: `saved note ${notes.length}` }] };
    }
    if (method === "tools/call" && params.name === "list_notes") {
      return { content: [{ type: "text", text: JSON.stringify(notes) }], structuredContent: { notes } };
    }
    return undefined;
  };

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const body = JSON.parse(raw) as RecordedHttpRequest["body"];
      requests.push({ headers: req.headers, body });
      if (options.requireToken !== undefined && req.headers.authorization !== `Bearer ${options.requireToken}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_token" }));
        return;
      }
      if (body.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const answer = () => {
        const value = result(body.method ?? "", body.params ?? {});
        const message = value === undefined
          ? { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: `method not found: ${body.method}` } }
          : { jsonrpc: "2.0", id: body.id, result: value };
        const headers: Record<string, string> = body.method === "initialize" ? { "mcp-session-id": SESSION } : {};
        if (options.sse) {
          res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
          res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
        } else {
          res.writeHead(200, { ...headers, "content-type": "application/json" });
          res.end(JSON.stringify(message));
        }
      };
      if (body.method === "tools/list" && options.delayMs !== undefined) setTimeout(answer, options.delayMs);
      else answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

export async function main() {
  const server = await startNotesHttpServer();
  console.log(server.url);
  await server.close();
}

if (process.argv[1] === import.meta.filename) await main();
