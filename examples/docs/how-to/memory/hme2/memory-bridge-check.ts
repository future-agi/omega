// The command behind "Check that it works" on the how-to "Serve memory over HTTP". It starts the
// bridge from memory-bridge.ts on a free local port and calls it over real HTTP as alice and bob
// (both org acme), as dan (org globex), then as a caller with no token. From the repository root:
//   node --import tsx <this file>
import type { AddressInfo } from "node:net";
import { InMemoryMemoryStore } from "@omega/memory";
import { DEMO_CALLERS, bearerTokens, createMemoryServer } from "./memory-bridge.ts";

export interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

/** One HTTP call to the bridge, with the caller's bearer token when there is one. */
export async function call(
  base: string,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown
): Promise<Reply> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await fetch(base + path, init);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** What a reply shows on the page: the error, the contents found, or the body without ids. */
function shown(reply: Reply): string {
  if (typeof reply.body.error === "string") return reply.body.error;
  const found = (reply.body.results ?? reply.body.records) as { content: string }[] | undefined;
  if (found !== undefined) return JSON.stringify(found.map((item) => item.content));
  return typeof reply.body.id === "string" ? "stored" : JSON.stringify(reply.body);
}

export async function main() {
  const store = new InMemoryMemoryStore();
  const server = createMemoryServer(store, bearerTokens(DEMO_CALLERS));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const alice = (method: string, path: string, body?: unknown) =>
    call(base, "alice-token", method, path, body);
  const bob = (method: string, path: string, body?: unknown) =>
    call(base, "bob-token", method, path, body);
  const dan = (method: string, path: string, body?: unknown) =>
    call(base, "dan-token", method, path, body);
  const replies: [string, Reply][] = [];
  const log = (label: string, reply: Reply) => {
    replies.push([label, reply]);
    console.log(`${label}: ${reply.status} ${shown(reply)}`);
    return reply;
  };
  try {
    const note = log("alice stores a user note", await alice("POST", "/memory/put", {
      scope: "user",
      content: "Alice prefers refund updates by email."
    }));
    log("dan stores a user note", await dan("POST", "/memory/put", {
      scope: "user",
      content: "Dan prefers refund updates by phone."
    }));
    const rule = log("alice stores an org rule", await alice("POST", "/memory/put", {
      scope: "org",
      content: "Acme refunds purchases within 30 days."
    }));
    const query = { query: "refund updates purchases", scope: "user" };
    log("dan searches user memory", await dan("POST", "/memory/search", query));
    log("dan lists org memory", await dan("GET", "/memory/list?scope=org"));
    log("alice lists org memory", await alice("GET", "/memory/list?scope=org"));
    const orgQuery = { query: "refunds", scope: "org" };
    log("bob searches org memory", await bob("POST", "/memory/search", orgQuery));
    log("bob deletes alice's org rule", await bob("DELETE", `/memory/${String(rule.body.id)}`));
    log("dan deletes alice's note", await dan("DELETE", `/memory/${String(note.body.id)}`));
    log("alice deletes her note", await alice("DELETE", `/memory/${String(note.body.id)}`));
    const workspace = { query: "refunds", scope: "workspace" };
    log("alice searches workspace memory", await alice("POST", "/memory/search", workspace));
    const global = { scope: "global", content: "Everyone gets free shipping." };
    log("alice stores a global note", await alice("POST", "/memory/put", global));
    log("a caller with no token", await call(base, undefined, "GET", "/memory/list?scope=user"));
  } finally {
    server.close();
    server.closeAllConnections();
  }
  return { replies, records: await store.list() };
}

if (process.argv[1] === import.meta.filename) await main();
