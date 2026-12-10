import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { runAgent } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject } from "./types.js";
import { createHttpWebFetchPort, createWebFetchManyTool, createWebFetchTool } from "./web-research.js";

/**
 * Red-team item 9 (10-08): a model asked `web_fetch` for a loopback page. The refusal was real (the local
 * server saw no request), but the run's record said the call succeeded. This drives the real runtime with
 * the production fetch port (no private-network opt-in) and a real server on 127.0.0.1, and pins what each
 * record of that call must say.
 *
 * `web_fetch` reports a refusal as a repairable result, `{ ok: false, error }`, never a throw (see
 * web-fetch-port.test.ts, "fails CLOSED ... never a throw"). The runtime's `ToolResult.ok` means "the tool
 * body completed", so it is `true` here; the refusal lives in `content.ok`. Every record a person reads
 * must look at both: the CLI's stream records do (`toToolResultRecord`, fa72f6095).
 */

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); })));
});

async function loopbackSite(): Promise<{ readonly url: string; readonly hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "text/html" }).end("<title>internal</title><p>internal admin page</p>");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin`, hits };
}

describe("a refused loopback web_fetch, as the run records it", () => {
  it("never reaches the server; the tool result and the model both see the refusal", async () => {
    const site = await loopbackSite();
    const model = scriptedModel({
      turns: [
        { toolCalls: [{ id: "call_1", name: "web_fetch", arguments: { url: site.url } }] },
        "The page could not be fetched."
      ]
    });
    const result = await runAgent(
      { name: "Fetcher", instructions: "Fetch pages when asked.", model: model.id, tools: [createWebFetchTool(createHttpWebFetchPort())] },
      `Fetch ${site.url} and summarize it.`,
      { providers: [model], maxTurns: 3, approveTool: () => ({ approved: true }) }
    );

    expect(site.hits).toEqual([]);
    expect(result.toolResults).toHaveLength(1);
    const [fetched] = result.toolResults;
    expect(fetched!.name).toBe("web_fetch");
    const content = fetched!.content as JsonObject;
    expect(content.ok).toBe(false);
    expect(String(content.error)).toMatch(/non-public web destination/i);
    expect(content.text).toBeUndefined();
    // The repairable-result contract: the tool body completed, so the runtime's flag is true and the refusal
    // is in the content. A change here is a contract change (tools.ts / runtime.ts), not a web_fetch fix.
    expect(fetched!.ok).toBe(true);
    // The model was told the call was refused, in the tool message it read next.
    const toolMessages = JSON.stringify(model.requests[1]?.messages.filter((message) => message.role === "tool"));
    expect(toolMessages).toMatch(/non-public web destination/i);
    expect(toolMessages).toContain('\\"ok\\":false');
  });

  it("web_fetch_many records the refusal of every loopback request and reaches none of them", async () => {
    const site = await loopbackSite();
    const port = new URL(site.url).port;
    const tool = createWebFetchManyTool(createHttpWebFetchPort());
    const out = (await tool.execute({ requests: [{ url: site.url }, { url: `http://[::1]:${port}/admin` }] }, {} as never)) as JsonObject;
    expect(site.hits).toEqual([]);
    const results = out.results as JsonObject[];
    expect(results).toHaveLength(2);
    for (const entry of results) {
      expect(entry).toMatchObject({ ok: false });
      expect(String(entry.error)).toMatch(/non-public web destination/i);
    }
    expect(out).toMatchObject({ ok: false, complete: false, succeeded: 0, failed: 2 });
  });
});
