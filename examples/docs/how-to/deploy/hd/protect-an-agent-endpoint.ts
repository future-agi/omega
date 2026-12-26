// The code behind "Protect an agent endpoint": a bearer-token check in the HTTP handler, before any
// model call, and a run identity taken from the token, so each caller's memory stays their own.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { agent, InMemoryMemoryStore, runAgent, type MemoryStore } from "@omega/core";

// Step 1: know your callers by the SHA-256 of their token.
export interface Caller {
  readonly userId: string;
  readonly orgId: string;
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function loadCallers(json = process.env.AGENT_CALLERS ?? "[]") {
  const rows = JSON.parse(json) as (Caller & { tokenSha256: string })[]; // (1)
  return new Map(rows.map(({ tokenSha256, userId, orgId }) => [tokenSha256, { userId, orgId }]));
}

export function callerFor(authorization: string | undefined, callers: ReadonlyMap<string, Caller>) {
  const token = /^Bearer (\S+)$/i.exec(authorization ?? "")?.[1];
  return token === undefined ? undefined : callers.get(sha256(token)); // (2)
}

// Step 2: an agent that remembers the conversation.
export const assistant = agent({
  name: "Account assistant",
  instructions: "Answer in one sentence, using what the user told you earlier when it helps.",
  model: "openai:gpt-6-luna",
  memory: {
    enabled: true,
    scopes: ["session"], // (1)
    writeUserMessages: true,
    writeAssistantMessages: true
  }
});

// Step 3: check the token first, then run as that caller.
async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes <= 16 * 1024) chunks.push(chunk);
  }
  try {
    if (bytes > 16 * 1024) return null;
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export function createProtectedServer(callers: ReadonlyMap<string, Caller>, memory: MemoryStore) {
  return createServer(async (req, res) => {
    const send = (status: number, json: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(json));
    };
    if (req.method !== "POST" || req.url !== "/chat") return send(404, { error: "Not found." });
    const caller = callerFor(req.headers.authorization, callers);
    if (caller === undefined) {
      req.resume(); // (1)
      const challenge = { "www-authenticate": "Bearer" };
      return send(401, { error: "Send Authorization: Bearer <token>." }, challenge);
    }
    const body = (await readBody(req)) as { message?: unknown; conversation?: unknown } | null;
    if (typeof body?.message !== "string") return send(400, { error: 'Send {"message": "..."}.' });
    const conversation = typeof body.conversation === "string" ? body.conversation : "default";
    try {
      const result = await runAgent(assistant, body.message, {
        memory,
        run: {
          userId: caller.userId, // (2)
          orgId: caller.orgId,
          sessionId: `${caller.userId}/${conversation}` // (3)
        }
      });
      send(200, { reply: result.content });
    } catch (error) {
      console.error(error);
      send(502, { error: "The agent could not answer." });
    }
  });
}

export async function main(port = 3000) {
  const server = createProtectedServer(loadCallers(), new InMemoryMemoryStore()); // (1)
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`POST http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`);
  return server;
}

if (process.argv[1] === import.meta.filename) await main();
