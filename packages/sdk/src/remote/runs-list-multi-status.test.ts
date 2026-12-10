import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const PAGE = { runs: [], total: 0, nextOffset: null };
const THREAD_PATH = "/studio/v1/threads/t%201/runs";

function setup() {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const client = connect(BASE, { token: "test-token", fetch: async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(PAGE), { status: 200 });
  } });
  return { client, calls };
}

// The array form is new; this call type keeps the file compilable against a client that takes one status only.
type Options = { readonly threadId?: string; readonly status?: unknown; readonly traceId?: string; readonly limit?: number; readonly offset?: number };
const list = (client: ReturnType<typeof setup>["client"], options: Options) => client.runs.list(options as unknown as Parameters<typeof client.runs.list>[0]);

describe("runs.list with several statuses", () => {
  it("sends several statuses as one comma-separated status value, in the caller's order", async () => {
    const { client, calls } = setup();
    expect(await list(client, { status: ["failed", "succeeded"] })).toEqual(PAGE);
    await list(client, { status: ["queued", "running", "paused"], limit: 5, offset: 2 });
    expect(calls.map(call => call.url)).toEqual([
      `${BASE}/studio/v1/runs?status=failed%2Csucceeded&limit=10&offset=0`,
      `${BASE}/studio/v1/runs?status=queued%2Crunning%2Cpaused&limit=5&offset=2`
    ]);
    expect(calls.every(call => call.init?.method === "GET" && call.init.body === undefined)).toBe(true);
  });

  it("decodes on the server side to the listed statuses", async () => {
    const { client, calls } = setup();
    await list(client, { status: ["interrupted", "cancelled", "waiting"] });
    expect(new URL(calls[0]!.url).searchParams.get("status")?.split(",")).toEqual(["interrupted", "cancelled", "waiting"]);
  });

  it("sends every known status at once", async () => {
    const { client, calls } = setup();
    const all = ["succeeded", "failed", "waiting", "running", "paused", "interrupted", "cancelled", "queued"] as const;
    await list(client, { status: all });
    expect(new URL(calls[0]!.url).searchParams.get("status")).toBe(all.join(","));
  });

  it("filters a thread's runs and combines with traceId", async () => {
    const { client, calls } = setup();
    await list(client, { threadId: "t 1", status: ["failed", "cancelled"] });
    await list(client, { status: ["failed", "cancelled"], traceId: "trace-1" });
    expect(calls.map(call => call.url)).toEqual([
      `${BASE}${THREAD_PATH}?status=failed%2Ccancelled&limit=10&offset=0`,
      `${BASE}/studio/v1/runs?status=failed%2Ccancelled&traceId=trace-1&limit=10&offset=0`
    ]);
  });

  it("sends a one-member array like the single status", async () => {
    const { client, calls } = setup();
    await list(client, { status: ["failed"] });
    await list(client, { status: "failed" });
    expect(calls.map(call => call.url)).toEqual([
      `${BASE}/studio/v1/runs?status=failed&limit=10&offset=0`,
      `${BASE}/studio/v1/runs?status=failed&limit=10&offset=0`
    ]);
  });

  it("keeps the single-status form byte-identical on the wire", async () => {
    const { client, calls } = setup();
    await list(client, { status: "queued" });
    await list(client, { threadId: "t 1", status: "succeeded", limit: 3, offset: 1 });
    expect(calls.map(call => call.url)).toEqual([
      `${BASE}/studio/v1/runs?status=queued&limit=10&offset=0`,
      `${BASE}${THREAD_PATH}?status=succeeded&limit=3&offset=1`
    ]);
  });

  it("refuses an empty array, a non-string member, a duplicate and an unknown status before any request", async () => {
    const { client, calls } = setup();
    const sparse = ["failed", , "succeeded"];
    const bad: unknown[] = [
      [], [1], ["failed", 1], [null], ["failed", undefined], [new String("failed")], [["failed"]], sparse,
      ["failed", "failed"], ["succeeded", "failed", "succeeded"],
      ["unknown"], ["failed", "queued", "queued"], ["Failed"], ["failed "], [""], ["failed,succeeded"]
    ];
    for (const scope of [{}, { threadId: "t 1" }]) {
      for (const status of bad) {
        const promise = list(client, { ...scope, status });
        await expect(promise).rejects.toBeInstanceOf(RemoteAgentError);
        await expect(promise).rejects.toMatchObject({ status: null, code: "invalid_request" });
      }
    }
    expect(calls).toEqual([]);
  });

  it("refuses a comma-joined string, since a single status is one name", async () => {
    const { client, calls } = setup();
    await expect(list(client, { status: "failed,succeeded" })).rejects.toMatchObject({ status: null, code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("reads the status option once and does not change the caller's array", async () => {
    const { client, calls } = setup();
    let reads = 0;
    const statuses = Object.freeze(["cancelled", "failed"]);
    const options = {} as Record<string, unknown>;
    Object.defineProperty(options, "status", { enumerable: true, get() { reads += 1; return statuses; } });
    await list(client, options as Options);
    expect(reads).toBe(1);
    expect(statuses).toEqual(["cancelled", "failed"]);
    expect(new URL(calls[0]!.url).searchParams.get("status")).toBe("cancelled,failed");
  });

  it("ignores a status array the options only inherit", async () => {
    const { client, calls } = setup();
    await list(client, Object.create({ status: ["failed", "succeeded"] }) as Options);
    expect(calls.map(call => call.url)).toEqual([`${BASE}/studio/v1/runs`]);
  });
});
