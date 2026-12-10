// threads.search of the client from @omega/sdk/langgraph takes langgraph-sdk's ThreadSortBy names for the sorts this server has (thread_id,
// created_at, updated_at, status) beside the Omega names, and refuses the one it does not have (state_updated_at) before any request,
// without echoing it. The client of connect() takes updatedAt, createdAt and name only.
import { describe, expect, it } from "vitest";
import { Client } from "../langgraph/index.js";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
function recorder(langGraph = true) {
  const urls: string[] = [];
  const fetch = async (url: string): Promise<Response> => {
    urls.push(url);
    return new Response(JSON.stringify({ threads: [], total: 0, nextOffset: null }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = langGraph ? new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch } }) : connect(BASE, { token: "t", fetch });
  return { urls, client: client as unknown as ReturnType<typeof connect> };
}
const search = (client: ReturnType<typeof recorder>["client"], sortBy: string): Promise<unknown> =>
  client.threads.search({ sortBy, sortOrder: "desc" } as unknown as Parameters<typeof client.threads.search>[0]);

describe("threads.search sorts of the LangGraph-compatible client", () => {
  it.each([["created_at", "createdAt"], ["updated_at", "updatedAt"], ["createdAt", "createdAt"], ["updatedAt", "updatedAt"], ["name", "name"], ["thread_id", "id"], ["id", "id"], ["status", "status"]])(
    "sends %s as %s", async (given, sent) => {
      const { urls, client } = recorder();
      await search(client, given);
      expect(new URL(urls[0]!).searchParams.get("sort")).toBe(sent);
    });

  it.each(["state_updated_at"])("refuses %s before any request, without echoing it", async (given) => {
    const { urls, client } = recorder();
    const error = await search(client, given).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect((error as RemoteAgentError).message).not.toContain(given);
    expect((error as RemoteAgentError).message).toContain("created_at");
    expect(urls).toEqual([]);
  });
});

describe("threads.search sorts of connect()", () => {
  it.each([["createdAt", "createdAt"], ["updatedAt", "updatedAt"], ["name", "name"]])("sends %s as %s", async (given, sent) => {
    const { urls, client } = recorder(false);
    await search(client, given);
    expect(new URL(urls[0]!).searchParams.get("sort")).toBe(sent);
  });

  it.each(["created_at", "updated_at", "thread_id", "status", "id", "state_updated_at"])("refuses %s before any request, without echoing it", async (given) => {
    const { urls, client } = recorder(false);
    const error = await search(client, given).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect((error as RemoteAgentError).message).not.toContain(given);
    expect(urls).toEqual([]);
  });
});
