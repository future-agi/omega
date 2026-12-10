// Receipts: the audit trail read and checked, and the receipt a run deletion leaves.
// No server runs: a fake fetch records each request, including headers and bodies, and answers it once.
import { describe, expect, it } from "vitest";
import { Client, connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";

interface Call {
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | undefined;
  readonly init: RequestInit | undefined;
}

function recorder(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const call: Call = {
      path: url.startsWith(BASE) ? url.slice(BASE.length) : url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
      init
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

const LISTED = { receipts: [{ id: "rcpt_2", rowId: "row_2", seq: 2, action: "run.cancel" }], total: 2 };
const VERIFIED = { ok: true, length: 2, checkedAt: "2026-11-19T00:00:00.000Z", break: null, breaks: [], segments: 1 };

describe("receipts.list", () => {
  it("lists the audit trail with GET /studio/v1/receipts and returns the answer unchanged", async () => {
    const { calls, fetch } = recorder(() => json(200, LISTED));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.receipts.list()).toEqual(LISTED);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.path).toBe("/studio/v1/receipts");
    expect(calls[0]!.body).toBeUndefined();
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.headers.has("content-type")).toBe(false);
    expect(calls[0]!.headers.has("idempotency-key")).toBe(false);
  });

  it("sends each filter and the limit as a query value, encoded", async () => {
    const { calls, fetch } = recorder(() => json(200, LISTED));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.receipts.list({ runId: "run /1", threadId: "t&1", interruptId: "i?1", limit: 25 });
    expect(calls[0]!.path).toBe("/studio/v1/receipts?runId=run+%2F1&threadId=t%261&interruptId=i%3F1&limit=25");
    await client.receipts.list({ limit: 1000 });
    expect(calls[1]!.path).toBe("/studio/v1/receipts?limit=1000");
    await client.receipts.list({ runId: "r" });
    expect(calls[2]!.path).toBe("/studio/v1/receipts?runId=r");
  });

  it("passes the signal to the request", async () => {
    const { calls, fetch } = recorder(() => json(200, LISTED));
    const client = connect(BASE, { token: TOKEN, fetch });
    const controller = new AbortController();
    await client.receipts.list({ signal: controller.signal });
    expect(calls[0]!.init?.signal).toBe(controller.signal);
  });

  it("refuses a bad filter, limit, signal or options before any request", async () => {
    const { calls, fetch } = recorder(() => json(200, LISTED));
    const client = connect(BASE, { token: TOKEN, fetch });
    const bad: unknown[] = [
      { runId: "" }, { runId: 7 }, { threadId: "" }, { interruptId: null },
      { limit: 0 }, { limit: 1001 }, { limit: 1.5 }, { limit: "5" }, { limit: Number.NaN },
      { signal: {} }, "run_1", 5
    ];
    for (const options of bad) {
      const error = await refusal(client.receipts.list(options as never));
      expect(error.code).toBe("invalid_request");
    }
    expect(calls).toHaveLength(0);
  });

  it("reads options as own fields only, each once", async () => {
    const { calls, fetch } = recorder(() => json(200, LISTED));
    const client = connect(BASE, { token: TOKEN, fetch });
    const inherited = Object.create({ runId: "inherited", limit: 3 }) as Record<string, unknown>;
    await client.receipts.list(inherited as never);
    expect(calls[0]!.path).toBe("/studio/v1/receipts");
    let reads = 0;
    const counted = { get runId() { reads += 1; return "run_1"; } };
    await client.receipts.list(counted);
    expect(reads).toBe(1);
    expect(calls[1]!.path).toBe("/studio/v1/receipts?runId=run_1");
  });

  it("surfaces a server refusal with its code", async () => {
    const { fetch } = recorder(() => json(400, { error: { code: "invalid_request", message: "A bad limit." } }));
    const client = connect(BASE, { token: TOKEN, fetch });
    const error = await refusal(client.receipts.list({ limit: 5 }));
    expect(error.status).toBe(400);
    expect(error.code).toBe("invalid_request");
  });
});

describe("receipts.verify", () => {
  it("checks the chain with POST /studio/v1/receipts/verify and no body", async () => {
    const { calls, fetch } = recorder(() => json(200, VERIFIED));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.receipts.verify()).toEqual(VERIFIED);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.path).toBe("/studio/v1/receipts/verify");
    expect(calls[0]!.body).toBeUndefined();
    expect(calls[0]!.headers.has("content-type")).toBe(false);
    expect(calls[0]!.headers.has("idempotency-key")).toBe(false);
  });

  it("returns a break as the server reports it, and passes the signal", async () => {
    const broken = { ...VERIFIED, ok: false, break: { scope: "chain", segment: 1, seq: 2, afterSeq: 1, receiptId: null, receiptHash: null, reason: "previous_hash_mismatch", message: "m" }, breaks: [] };
    const { calls, fetch } = recorder(() => json(200, broken));
    const client = connect(BASE, { token: TOKEN, fetch });
    const controller = new AbortController();
    expect(await client.receipts.verify({ signal: controller.signal })).toEqual(broken);
    expect(calls[0]!.init?.signal).toBe(controller.signal);
  });

  it("refuses a bad signal or options before any request", async () => {
    const { calls, fetch } = recorder(() => json(200, VERIFIED));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect((await refusal(client.receipts.verify({ signal: {} } as never))).code).toBe("invalid_request");
    expect((await refusal(client.receipts.verify("x" as never))).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });
});

describe("runs.delete receipt", () => {
  it("returns the deleted view with the receipt id from the studio-receipt-id header", async () => {
    const { calls, fetch } = recorder(() => json(200, { deleted: "run_1" }, { "studio-receipt-id": "rcpt_9" }));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.runs.delete("run_1", { idempotencyKey: "k-1" })).toEqual({ deleted: "run_1", receiptId: "rcpt_9" });
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.path).toBe("/studio/v1/runs/run_1");
    expect(calls[0]!.headers.get("idempotency-key")).toBe("k-1");
  });

  it("leaves receiptId out when the server names no receipt, and keeps other fields", async () => {
    const { fetch } = recorder(() => json(200, { deleted: "run_1", extra: [1] }));
    const client = connect(BASE, { token: TOKEN, fetch });
    const result = await client.runs.delete("run_1");
    expect(result).toEqual({ deleted: "run_1", extra: [1] });
    expect(Object.hasOwn(result, "receiptId")).toBe(false);
  });

  it("ignores an empty receipt header", async () => {
    const { fetch } = recorder(() => json(200, { deleted: "run_1" }, { "studio-receipt-id": "" }));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(Object.hasOwn(await client.runs.delete("run_1"), "receiptId")).toBe(false);
  });

  it("takes the header receipt id over a receiptId field in the server body", async () => {
    const { fetch } = recorder(() => json(200, { deleted: "run_1", receiptId: "from-body" }, { "studio-receipt-id": "rcpt_9" }));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect((await client.runs.delete("run_1")).receiptId).toBe("rcpt_9");
  });
});

describe("Client class", () => {
  it("exposes receipts like connect does", async () => {
    const { calls, fetch } = recorder(() => json(200, LISTED));
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN });
    expect(typeof client.receipts.list).toBe("function");
    expect(typeof client.receipts.verify).toBe("function");
    void fetch; void calls;
  });
});
