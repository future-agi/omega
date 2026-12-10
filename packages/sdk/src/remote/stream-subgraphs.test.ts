// LangGraph's `streamSubgraphs` on runs.stream and runs.joinStream. Our default stays "nested frames included"; a fake
// fetch records every request, so refusals are shown to send none.
import { describe, expect, it } from "vitest";
import { connect, type RemoteRunStreamOptions } from "./index.js";

const BASE = "https://agent.example";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const END = "event: studio.end\ndata: {\"kind\":\"studio.end\",\"runId\":\"r1\",\"status\":\"succeeded\"}\n\n";

function recording() {
  const urls: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    urls.push(`${init?.method ?? "GET"} ${input}`);
    return init?.method === "POST"
      ? new Response(JSON.stringify({ id: "r1", status: "running", threadId: "t1" }), { status: 202 })
      : new Response(END, SSE);
  };
  return { urls, client: connect(BASE, { token: "t", fetch }) };
}
async function drain(stream: AsyncIterable<unknown>): Promise<void> { for await (const part of stream) void part; }
const opts = (value: object) => ({ streamMode: "values", ...value }) as RemoteRunStreamOptions;
const GET = `GET ${BASE}/studio/v1/runs/r1/stream?streamMode=values`;

const CASES: Array<[string, object, string]> = [
  ["no name", {}, GET],
  ["subgraphs false", { subgraphs: false }, `${GET}&subgraphs=false`],
  ["subgraphs true", { subgraphs: true }, GET],
  ["streamSubgraphs false", { streamSubgraphs: false }, `${GET}&subgraphs=false`],
  ["streamSubgraphs true", { streamSubgraphs: true }, GET]
];
const REFUSED: Array<[string, object]> = [
  ["both names", { streamSubgraphs: true, subgraphs: true }],
  ["both names, both false", { streamSubgraphs: false, subgraphs: false }],
  ["both names, different", { streamSubgraphs: false, subgraphs: true }],
  ["string", { streamSubgraphs: "false" }],
  ["null", { streamSubgraphs: null }],
  ["number", { streamSubgraphs: 0 }]
];

describe("streamSubgraphs", () => {
  it.each(CASES)("joinStream: %s", async (_label, options, url) => {
    const { urls, client } = recording();
    await drain(client.runs.joinStream("r1", opts(options)));
    expect(urls).toEqual([url]);
  });

  it.each(CASES)("runs.stream: %s", async (_label, options, url) => {
    const { urls, client } = recording();
    await drain(await client.runs.stream({ input: "hi" }, { threadId: "t1", ...opts(options) }));
    expect(urls).toEqual([`POST ${BASE}/studio/v1/threads/t1/runs`, url]);
  });

  it("without streamMode no query is sent", async () => {
    const { urls, client } = recording();
    await drain(client.runs.joinStream("r1", { streamSubgraphs: false }));
    expect(urls).toEqual([`GET ${BASE}/studio/v1/runs/r1/stream`]);
  });

  it.each(REFUSED)("joinStream refuses %s before any request", async (_label, options) => {
    const { urls, client } = recording();
    expect(() => client.runs.joinStream("r1", opts(options))).toThrow(/invalid_request|streamSubgraphs/);
    expect(urls).toEqual([]);
  });

  it.each(REFUSED)("runs.stream refuses %s before any request", async (_label, options) => {
    const { urls, client } = recording();
    await expect(client.runs.stream({ input: "hi" }, { threadId: "t1", ...opts(options) })).rejects.toThrow(/streamSubgraphs/);
    expect(urls).toEqual([]);
  });
});
