import { describe, expect, it } from "vitest";
import { McpHttpClient } from "./mcp.js";

function fixture(listPage: (cursor: string | undefined) => unknown) {
  const cursors: (string | undefined)[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {} });
    if (method !== "tools/list") throw new Error(`Unexpected RPC method: ${method}`);
    cursors.push(params?.cursor);
    return Response.json({ jsonrpc: "2.0", id, result: await listPage(params?.cursor) });
  };
  return {
    cursors,
    client: (cacheToolsList?: boolean) => new McpHttpClient({
      url: "https://fixture.invalid/mcp", fetch,
      ...(cacheToolsList === undefined ? {} : { cacheToolsList })
    })
  };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { open, promise };
}

const page = (name: string) => ({ tools: [{ name }] });

describe("McpHttpClient tool-list cache", () => {
  it("reuses the complete discovery only when enabled, not by default or with false", async () => {
    for (const enabled of [undefined, false, true]) {
      let version = 1;
      const server = fixture((cursor) => cursor ? page(`last-${version}`) : {
        ...page(`first-${version}`), nextCursor: "next"
      });
      const client = server.client(enabled);
      const first = [{ name: "first-1" }, { name: "last-1" }];
      expect(await client.listTools()).toEqual(first);
      version++;
      expect(await client.listTools()).toEqual(enabled ? first : [{ name: "first-2" }, { name: "last-2" }]);
      expect(server.cursors).toEqual(enabled ? [undefined, "next"] : [undefined, "next", undefined, "next"]);
    }
  });

  it("coalesces overlapping discoveries only with caching and gives each caller an independent snapshot", async () => {
    for (const enabled of [false, true]) {
      const started = gate();
      const release = gate();
      const tool = { name: "lookup", inputSchema: { properties: { q: { enum: ["original"] } } } };
      const server = fixture(async () => {
        started.open();
        await release.promise;
        return { tools: [tool] };
      });
      const client = server.client(enabled);
      const first = client.listTools();
      await started.promise;
      const concurrent = client.listTools();
      release.open();
      const [a, b] = await Promise.all([first, concurrent]);
      const schema = a[0]!.inputSchema as typeof tool.inputSchema;
      schema.properties.q.enum.push("edited");
      a.pop();
      expect(b).toEqual([tool]);
      expect(await client.listTools()).toEqual([tool]);
      expect(server.cursors).toHaveLength(enabled ? 1 : 3);
    }
  });

  it("retries from the first page after a failed discovery and caches the successful retry", async () => {
    let broken = true;
    const server = fixture((cursor) => cursor
      ? (broken ? { tools: [{}] } : page("last"))
      : { ...page(broken ? "discarded" : "fresh"), nextCursor: "next" });
    const client = server.client(true);
    await expect(client.listTools()).rejects.toThrow("non-empty string name");
    broken = false;
    const expected = [{ name: "fresh" }, { name: "last" }];
    expect(await client.listTools()).toEqual(expected);
    expect(await client.listTools()).toEqual(expected);
    expect(server.cursors).toEqual([undefined, "next", undefined, "next"]);
  });

  it("invalidates only the selected client's completed list, even at the same URL", async () => {
    let version = 1;
    const server = fixture(() => page(`v${version}`));
    const a = server.client(true);
    const b = server.client(true);
    expect(await a.listTools()).toEqual([{ name: "v1" }]);
    version++;
    expect(await b.listTools()).toEqual([{ name: "v2" }]);
    version++;
    a.invalidateToolsList();
    expect(server.cursors).toHaveLength(2);
    expect(await a.listTools()).toEqual([{ name: "v3" }]);
    expect(await b.listTools()).toEqual([{ name: "v2" }]);
    expect(await a.listTools()).toEqual([{ name: "v3" }]);
    expect(server.cursors).toHaveLength(3);
  });

  it("does not let an invalidated in-flight success replace a completed refresh", async () => {
    const started = gate();
    const release = gate();
    let calls = 0;
    const server = fixture(async () => {
      if (++calls !== 1) return page("new");
      started.open();
      await release.promise;
      return page("old");
    });
    const client = server.client(true);
    const old = client.listTools();
    await started.promise;
    try {
      client.invalidateToolsList();
      expect(await client.listTools()).toEqual([{ name: "new" }]);
    } finally {
      release.open();
      await old;
    }
    expect(await old).toEqual([{ name: "old" }]);
    expect(await client.listTools()).toEqual([{ name: "new" }]);
    expect(calls).toBe(2);
  });

  it("does not let an invalidated in-flight failure evict a pending refresh", async () => {
    const oldStarted = gate();
    const newStarted = gate();
    const finishOld = gate();
    const finishNew = gate();
    let calls = 0;
    const server = fixture(async () => {
      if (++calls === 1) {
        oldStarted.open();
        await finishOld.promise;
        return { tools: [{}] };
      }
      newStarted.open();
      await finishNew.promise;
      return page("new");
    });
    const client = server.client(true);
    const old = expect(client.listTools()).rejects.toThrow("non-empty string name");
    await oldStarted.promise;
    try {
      client.invalidateToolsList();
      const fresh = client.listTools();
      await newStarted.promise;
      finishOld.open();
      await old;
      const joined = client.listTools();
      finishNew.open();
      const expected = [{ name: "new" }];
      expect(await Promise.all([fresh, joined])).toEqual([expected, expected]);
      expect(await client.listTools()).toEqual(expected);
      expect(calls).toBe(2);
    } finally {
      finishOld.open();
      finishNew.open();
      await old;
    }
  });
});
