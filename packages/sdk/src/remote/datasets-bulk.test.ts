import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import { STUDIO_DEFAULT_MAX_BODY_BYTES } from "@omega/studio-protocol";

const BASE = "https://agent.example/team";
const TOKEN = "test-token-7f3a9c";
const NAME = "support-set";
const BULK = `/team/studio/v1/datasets/${NAME}/rows:bulk`;

// Structural surface so the contracts run (and fail by behaviour) before the methods exist.
interface Options { signal?: AbortSignal; batchSize?: unknown; rows?: unknown; idempotencyKey?: unknown }
interface Datasets {
  get(name: unknown, options?: Options): Promise<{ rows: readonly Record<string, unknown>[] } & Record<string, unknown>>;
  addRows(name: unknown, rows: unknown, options?: Options): Promise<Record<string, unknown>>;
}

interface Call { url: string; method: string; headers: Headers; text: string | undefined }

/** Answers each bulk batch with the rows it got; `fail` maps a call index to an error status. */
function bulkServer(fail: Record<number, number> = {}, start = 0) {
  const calls: Call[] = [];
  let total = start;
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    const text = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url: new URL(url).pathname, method: init?.method ?? "GET", headers: new Headers(init?.headers), text });
    const status = fail[calls.length - 1];
    if (status !== undefined) {
      const code = status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 404 ? "not_found" : "invalid_rows";
      return new Response(JSON.stringify({ error: { code, message: `refused with ${status}` } }), { status, headers: { "content-type": "application/json" } });
    }
    const lines = (text ?? "").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
    const added = lines.map((line, index) => ({ id: `r${total + index + 1}`, input: line.input, output: line.output ?? null, source: null,
      createdAt: "2026-11-24T00:00:00.000Z", ...(line.split === undefined ? {} : { split: line.split }) }));
    total += added.length;
    return new Response(JSON.stringify({ protocol: "studio-datasets/1", dataset: NAME, added, rows: total }),
      { status: 201, headers: { "content-type": "application/json" } });
  } });
  return { calls, datasets: (client as unknown as { datasets: Datasets }).datasets };
}

const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ input: { q: `question ${index}` }, output: `answer ${index}` }));
const jsonl = (text: string | undefined) => (text ?? "").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as unknown);
const unknownOutcome = /outcome unknown:\s*may have been stored/i;
const conflictMessage = "This Idempotency-Key was used for a different dataset batch. Restore the saved dataset, rows, row order, and batch size, then replay with the same upload ID. A new upload ID appends a second copy of rows already stored.";
const inFlightMessage = "A dataset batch with this Idempotency-Key is still in flight. Wait, then replay with the same upload ID, dataset, rows, row order, and batch size.";

function expectBatchError(error: unknown, expected: {
  name: string; status: number | null; code: string; outcome: "refused" | "unknown";
}, message: RegExp) {
  const shape = { ...expected, message: expect.stringMatching(message) };
  expect(error).toStrictEqual(shape);
  const data = JSON.parse(JSON.stringify(error)) as { message: string };
  expect(data).toStrictEqual(shape);
  if (expected.outcome === "unknown") {
    expect(data.message).not.toMatch(/was refused|could not reach the agent server/i);
  }
}

const expectAbort = (error: unknown) => expectBatchError(error,
  { name: "AbortError", status: null, code: "aborted", outcome: "unknown" }, unknownOutcome);

describe("datasets.addRows", () => {
  it("sends the rows in batches of JSON Lines to the bulk route and counts what was added", async () => {
    const { calls, datasets } = bulkServer({}, 3);
    const result = await datasets.addRows(NAME, [...rows(4), { input: "last", split: "holdout" }], { batchSize: 2 });
    expect(calls.map((call) => [call.method, call.url])).toEqual([["POST", BULK], ["POST", BULK], ["POST", BULK]]);
    for (const call of calls) expect(call.headers.get("content-type")).toBe("application/x-ndjson");
    expect(jsonl(calls[0]!.text)).toEqual([{ input: { q: "question 0" }, output: "answer 0" }, { input: { q: "question 1" }, output: "answer 1" }]);
    expect(jsonl(calls[2]!.text)).toEqual([{ input: "last", split: "holdout" }]);
    expect(result).toEqual({ protocol: "studio-datasets/1", dataset: NAME, added: 5, rows: 8, batches: 3, replayed: 0, complete: true, errors: [], notSent: 0 });
  });

  it("counts mixed acknowledgements using the body marker or the legacy header", async () => {
    const answers = [
      { replayed: false, header: true },
      { replayed: true, header: false },
      { header: true },
      { header: false }
    ];
    let calls = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async (_url, init) => {
      const { replayed, header } = answers[calls++]!;
      return new Response(JSON.stringify({ protocol: "studio-datasets/1", dataset: NAME,
        added: jsonl(typeof init?.body === "string" ? init.body : undefined), rows: calls * 2, replayed
      }), { status: 201, headers: header ? { "Idempotent-Replayed": "true" } : {} });
    } });
    expect(await client.datasets.addRows(NAME, rows(8), { batchSize: 2 })).toMatchObject({
      added: 8, rows: 8, batches: 4, replayed: 2, complete: true
    });
  });

  it("uses batches of 100 rows when no batch size is given, and leaves a null output out of the line", async () => {
    const { calls, datasets } = bulkServer();
    const result = await datasets.addRows(NAME, [...rows(150), { input: "x", output: null }]);
    expect(calls).toHaveLength(2);
    expect(jsonl(calls[0]!.text)).toHaveLength(100);
    expect(jsonl(calls[1]!.text).at(-1)).toEqual({ input: "x" });
    expect(result).toMatchObject({ added: 151, rows: 151, batches: 2, complete: true });
  });

  it("uses distinct batch keys, repeats an explicit upload ID and generates IDs for independent uploads", async () => {
    const { calls, datasets } = bulkServer();
    const given = rows(3);
    for (const key of ["!~".repeat(100), "!~".repeat(100), undefined, undefined]) {
      expect((await datasets.addRows(NAME, given, { batchSize: 2, idempotencyKey: key })).complete).toBe(true);
    }
    const keys = calls.map((call) => call.headers.get("idempotency-key"));
    expect(keys.every((key) => typeof key === "string" && key.length > 0)).toBe(true);
    expect(keys.slice(2, 4)).toEqual(keys.slice(0, 2));
    expect(calls.slice(2, 4).map((call) => call.text)).toEqual(calls.slice(0, 2).map((call) => call.text));
    expect(new Set(keys).size).toBe(6);
  });

  it("refuses an invalid upload ID before sending any batch", async () => {
    const { calls, datasets } = bulkServer();
    for (const key of ["", "a".repeat(201), "a b", "a\nb", "\x7f", "é", null, 1]) {
      await expect(datasets.addRows(NAME, rows(1), { idempotencyKey: key })).rejects.toMatchObject({
        code: "invalid_request", message: expect.stringMatching(/idempotencyKey/)
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("recognizes an acknowledgement whose dataset name was masked when the Location identifies the dataset", async () => {
    const client = connect(BASE, { token: TOKEN, fetch: async () => new Response(JSON.stringify({
      protocol: "studio-datasets/1", dataset: "support-[redacted]", added: [{ input: "one" }], rows: 1
    }), { status: 201, headers: { location: `/studio/v1/datasets/${NAME}` } }) });
    expect(await client.datasets.addRows(NAME, [{ input: "one" }])).toMatchObject({ dataset: NAME, complete: true, added: 1 });
  });

  it("does not count a malformed added-row entry as an acknowledgement", async () => {
    const client = connect(BASE, { token: TOKEN, fetch: async () => new Response(JSON.stringify({
      protocol: "studio-datasets/1", dataset: NAME, added: [null], rows: 1
    }), { status: 201 }) });
    await expect(client.datasets.addRows(NAME, [{ input: "one" }])).rejects.toMatchObject({
      status: 201, code: "invalid_response", message: expect.stringMatching(unknownOutcome)
    });
  });

  it("preserves the request hook's first error before fetch is called", async () => {
    const stopped = new Error("request hook stopped the upload");
    let fetched = false;
    const client = connect(BASE, { token: TOKEN, onRequest: () => { throw stopped; },
      fetch: async () => { fetched = true; return new Response(); } });
    await expect(client.datasets.addRows(NAME, [{ input: "one" }])).rejects.toBe(stopped);
    expect(stopped).not.toHaveProperty("batch");
    expect(stopped).not.toHaveProperty("idempotencyKey");
    expect(fetched).toBe(false);
  });

  it("classifies an unreadable 409 as unknown instead of a refusal", async () => {
    let calls = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async () => ++calls === 1
      ? new Response(JSON.stringify({ protocol: "studio-datasets/1", dataset: NAME, added: [{ input: 0 }], rows: 1 }), { status: 201 })
      : new Response('{"error":{"code":', { status: 409 }) });
    const result = await client.datasets.addRows(NAME, rows(3), { batchSize: 1 });
    expect(result).toMatchObject({ added: 1, notSent: 1, errors: [{ refused: false }] });
    expectBatchError(result.errors[0]?.error,
      { name: "RemoteAgentError", status: 409, code: "http_409", outcome: "unknown" }, unknownOutcome);
  });

  it("reports an acknowledgement for a different dataset as an unknown outcome", async () => {
    let calls = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async (_url, init) => {
      calls += 1;
      const added = jsonl(typeof init?.body === "string" ? init.body : undefined);
      return new Response(JSON.stringify({ protocol: "studio-datasets/1", dataset: calls === 2 ? "different-set" : NAME,
        added, rows: calls * 2 }), { status: 201, headers: { "content-type": "application/json" } });
    } });
    const result = await client.datasets.addRows(NAME, rows(5), { batchSize: 2 });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ added: 2, rows: 2, batches: 1, complete: false, notSent: 1 });
    expectBatchError(result.errors[0]?.error,
      { name: "RemoteAgentError", status: 201, code: "invalid_response", outcome: "unknown" }, unknownOutcome);
  });

  it("stops at a failed batch and reports which rows were not added", async () => {
    const { calls, datasets } = bulkServer({ 1: 422 });
    const result = await datasets.addRows(NAME, rows(5), { batchSize: 2 });
    expect(calls).toHaveLength(2);
    expect(result).toMatchObject({ added: 2, rows: 2, batches: 1, complete: false, notSent: 3 });
    const errors = result.errors as { batch: number; firstRow: number; rowCount: number; error: unknown }[];
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ batch: 1, firstRow: 2, rowCount: 2 });
    expectBatchError(errors[0]!.error,
      { name: "RemoteAgentError", status: 422, code: "invalid_rows", outcome: "refused" }, /\S/);
  });

  it("reports a later batch whose outcome is unknown as possibly added, not as not sent", async () => {
    let call = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async (_url, init) => {
      call += 1;
      if (call === 2) throw new TypeError("socket hang up");
      const lines = String(init?.body ?? "").split("\n").filter((line) => line !== "");
      return new Response(JSON.stringify({ protocol: "studio-datasets/1", dataset: NAME, added: lines.map((line, i) => ({ id: `r${i}`, input: JSON.parse(line).input })), rows: lines.length }),
        { status: 201, headers: { "content-type": "application/json" } });
    } });
    const datasets = (client as unknown as { datasets: Datasets }).datasets;
    const result = await datasets.addRows(NAME, rows(5), { batchSize: 2, idempotencyKey: `${NAME}:${TOKEN}` });
    expect(result).toMatchObject({ added: 2, batches: 1, replayed: 0, complete: false, notSent: 1 });
    const errors = result.errors as { batch: number; firstRow: number; rowCount: number; refused: boolean; error: unknown }[];
    expect(errors[0]).toMatchObject({ batch: 1, firstRow: 2, rowCount: 2, refused: false, idempotencyKey: `${NAME}:[redacted]` });
    expectBatchError(errors[0]!.error,
      { name: "RemoteAgentError", status: null, code: "network_error", outcome: "unknown" }, unknownOutcome);
  });

  it.each([
    ["AbortError", new DOMException("stopped by the caller", "AbortError")],
    ["HTTP-shaped error", new RemoteAgentError(429, "rate_limited", "stopped by the caller")]
  ])("reports an unknown outcome on later abort with %s", async (_name, reason) => {
    const controller = new AbortController();
    let call = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async (_url, init) => {
      call += 1;
      if (call === 2) { controller.abort(reason); throw controller.signal.reason; }
      const lines = String(init?.body ?? "").split("\n").filter((line) => line !== "");
      return new Response(JSON.stringify({ protocol: "studio-datasets/1", dataset: NAME, added: lines.map((line, i) => ({ id: `r${i}`, input: JSON.parse(line).input })), rows: lines.length }),
        { status: 201, headers: { "content-type": "application/json" } });
    } });
    const datasets = (client as unknown as { datasets: Datasets }).datasets;
    const result = await datasets.addRows(NAME, rows(6), { batchSize: 2, signal: controller.signal });
    expect(result).toMatchObject({ added: 2, batches: 1, complete: false, notSent: 2 });
    const [failure] = result.errors as { refused: boolean; error: unknown }[];
    expect(failure).toMatchObject({ refused: false });
    expectAbort(failure?.error);
  });

  it.each(["request hook", "direct signal"] as const)("treats an abort from the %s after storage as an unknown outcome", async (source) => {
    const controller = new AbortController();
    const reason = source === "request hook" ? { stopped: true }
      : new RemoteAgentError(422, "caller_abort", "The caller stopped reading");
    const given = rows(7);
    const received: unknown[][] = [];
    const stored: unknown[] = [];
    const server = createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== BULK) {
        response.writeHead(404).end();
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      for await (const chunk of request) body += chunk;
      const batch = jsonl(body);
      received.push(batch);
      stored.push(...batch);
      if (received.length === 2) {
        // If the client ignores the signal, close the connection before the test deadline.
        const deadline = setTimeout(() => response.destroy(), 2_000);
        response.on("close", () => clearTimeout(deadline));
        controller.abort(reason);
        return;
      }
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({
        protocol: "studio-datasets/1", dataset: NAME, added: batch, rows: stored.length
      }));
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
      const client = connect(`http://127.0.0.1:${address.port}/team`, {
        token: TOKEN,
        ...(source === "request hook" ? { onRequest: (_url: URL, init: RequestInit) => ({ ...init, signal: controller.signal }) } : {})
      });
      const signal = source === "direct signal" ? controller.signal : new AbortController().signal;
      const result = await client.datasets.addRows(NAME, given, { batchSize: 2, signal });
      expect(received).toEqual([given.slice(0, 2), given.slice(2, 4)]);
      expect(stored).toEqual(given.slice(0, 4));
      expectAbort(result.errors[0]?.error);
      expect(result).toMatchObject({ added: 2, rows: 2, batches: 1, complete: false, notSent: 3,
        errors: [{ batch: 1, firstRow: 2, rowCount: 2, refused: false }] });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
  });

  it("keeps the derived key when a request hook replaces headers", async () => {
    const headersSeen: (string | null)[] = [];
    const client = connect(BASE, {
      token: TOKEN,
      onRequest: (_url, init) => ({ ...init, headers: { accept: "application/json" } }),
      fetch: async (_url, init) => {
        headersSeen.push(new Headers(init?.headers).get("idempotency-key"));
        return Response.json({ protocol: "studio-datasets/1", dataset: NAME, added: [{ input: 1 }], rows: 1 }, { status: 201 });
      }
    });
    await client.datasets.addRows(NAME, [{ input: 1 }], { idempotencyKey: "saved-id" });
    expect(headersSeen).toEqual(["dataset-bulk:saved-id:0"]);
  });

  it("keeps the instruction to reconcile an earlier reservation", async () => {
    const client = connect(BASE, { token: TOKEN, fetch: async () => Response.json({
      error: { code: "idempotency_conflict", message: "Please reconcile the earlier request" }
    }, { status: 422 }) });
    await expect(client.datasets.addRows(NAME, [{ input: 1 }])).rejects.toThrow("Please reconcile the earlier request");
  });

  it("marks a batch the server refused as refused", async () => {
    const { datasets } = bulkServer({ 1: 422 });
    const result = await datasets.addRows(NAME, rows(5), { batchSize: 2 });
    expect((result.errors as { refused: boolean }[])[0]).toMatchObject({ refused: true });
  });

  it.each([
    [500, "internal_error", false], [502, "bad_gateway", false], [502, "http_502", false], [504, "gateway_timeout", false],
    [409, "idempotency_in_flight", false], [409, "idempotency_[redacted]", false], [409, "invalid_dataset", true],
    [413, "body_too_large", true], [422, "invalid_rows", true], [422, "idempotency_conflict", true]
  ] as const)("reports the outcome of a later HTTP %i batch (%s)", async (status, code, refused) => {
    const writesLater = !refused && status !== 409;
    const given = rows(5);
    const received: unknown[][] = [];
    const stored: unknown[] = given.slice(0, 2);
    const server = createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== BULK) {
        response.writeHead(404).end();
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      for await (const chunk of request) body += chunk;
      const batch = jsonl(body);
      received.push(batch);
      const later = received.length === 2;
      if (later && writesLater) stored.push(...batch);
      const value = later ? (code === "http_502" ? {} : { error: { code, message: `HTTP ${status}` } })
        : { protocol: "studio-datasets/1", dataset: NAME, added: batch, rows: stored.length, replayed: true };
      response.writeHead(later ? status : 201, { "content-type": "application/json" }).end(JSON.stringify(value));
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
      const client = connect(`http://127.0.0.1:${address.port}/team`, { token: TOKEN });
      const result = await client.datasets.addRows(NAME, given, { batchSize: 2 });
      expect(received).toEqual([given.slice(0, 2), given.slice(2, 4)]);
      expect(stored).toEqual(given.slice(0, writesLater ? 4 : 2));
      const specialMessage = code === "idempotency_in_flight" ? inFlightMessage : code === "idempotency_conflict" ? conflictMessage : undefined;
      if (specialMessage !== undefined) expect(result.errors[0]?.error.message).toBe(specialMessage);
      expectBatchError(result.errors[0]?.error, { name: "RemoteAgentError", status, code, outcome: refused ? "refused" : "unknown" },
        refused || specialMessage !== undefined ? /\S/ : unknownOutcome);
      expect(result).toMatchObject({ added: 2, rows: 2, batches: 1, complete: false, notSent: refused ? 3 : 1,
        errors: [{ batch: 1, firstRow: 2, rowCount: 2, refused, idempotencyKey: expect.stringMatching(/^[a-f0-9]{32}$/) }] });
      expect(result.replayed).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it.each([[401], [403], [404]])("throws the server's %s as a RemoteAgentError when nothing was added, without the token", async (status) => {
    const { calls, datasets } = bulkServer({ 0: status });
    const error = await datasets.addRows(NAME, rows(3), { batchSize: 2 }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect((error as RemoteAgentError).status).toBe(status);
    expect((error as RemoteAgentError).message).not.toBe("");
    expect(String(error)).not.toContain(TOKEN);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [409, "invalid_dataset", true, /was refused/],
    [422, "idempotency_conflict", true, conflictMessage],
    [409, "idempotency_in_flight", false, inFlightMessage],
    [503, "unavailable", false, "Dataset batch 0 outcome unknown: may have been stored."]
  ] as const)("throws structured progress for a first HTTP %i batch (%s)", async (status, code, refused, message) => {
    const token = `${TOKEN}:"`;
    const encoded = encodeURIComponent(token);
    const client = connect(BASE, { token, fetch: async () => new Response(JSON.stringify({
      error: { code, message: `Server response with ${token}`, details: { reason: [token, encoded, "safe"] } },
      diagnostic: "unrelated response field"
    }), { status }) });
    const error = await client.datasets.addRows(NAME, rows(3), { batchSize: 2, idempotencyKey: `${NAME}:${encoded}` })
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect((error as RemoteAgentError).message).toMatch(message);
    if (typeof message === "string") expect((error as RemoteAgentError).message).toBe(message);
    expect(error).toMatchObject({ name: "RemoteAgentError", status, code, batch: 0, firstRow: 0, rowCount: 2, refused,
      outcome: refused ? "refused" : "unknown", idempotencyKey: `${NAME}:[redacted]`,
      details: { reason: ["[redacted]", "[redacted]", "safe"] }
    });
    expect(error).not.toHaveProperty("cause");
    expect(JSON.stringify(error)).not.toContain("unrelated response field");
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it.each<[string, unknown, string]>([
    ["an empty list", [], "rows is a non-empty array of rows"],
    ["a row that is not an object", [{ input: 1 }, "two"], "rows[1] is a plain JSON object"],
    ["a row without input", [{ input: 1 }, { input: 2 }, { output: 3 }], "rows[2].input is required"],
    ["an unknown field", [{ input: 1, label: "x" }], "rows[0] has no field label"],
    ["a bad split name", [{ input: 1 }, { input: 2, split: "has space" }], "rows[1].split is a split name"]
  ])("refuses %s before sending anything, naming the row and field", async (_name, given, message) => {
    const { calls, datasets } = bulkServer();
    const error = await datasets.addRows(NAME, given).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect((error as RemoteAgentError).code).toBe("invalid_request");
    expect((error as RemoteAgentError).message).toContain(message);
    expect(error).not.toHaveProperty("batch");
    expect(error).not.toHaveProperty("idempotencyKey");
    expect(calls).toHaveLength(0);
  });

  it.each([[0], [1001], [1.5], ["10"]])("refuses batch size %s", async (batchSize) => {
    const { calls, datasets } = bulkServer();
    const error = await datasets.addRows(NAME, rows(2), { batchSize }).then(() => undefined, (caught: unknown) => caught);
    expect((error as RemoteAgentError).message).toContain("batchSize is a whole number from 1 to 1000");
    expect(calls).toHaveLength(0);
  });
});

describe("datasets.get rows filter", () => {
  const stored = [
    { id: "r1", input: { q: "refund", meta: { tier: "gold", tags: ["billing", "urgent"] } }, output: "ok", source: null, createdAt: null, split: "train" },
    { id: "r2", input: { q: "login", meta: { tier: "free", tags: ["auth"] } }, output: { label: "auth" }, source: null, createdAt: null, split: "test" },
    { id: "r3", input: "plain text", output: null, source: null, createdAt: null }
  ];
  function server() {
    const calls: string[] = [];
    const client = connect(BASE, { token: TOKEN, fetch: async (url) => {
      calls.push(new URL(url).pathname + new URL(url).search);
      return new Response(JSON.stringify({ protocol: "studio-datasets/1", name: NAME, location: null, rows: stored }), { status: 200 });
    } });
    return { calls, datasets: (client as unknown as { datasets: Datasets }).datasets };
  }
  const ids = (dataset: { rows: readonly Record<string, unknown>[] }) => dataset.rows.map((row) => row.id);

  it("keeps the rows of the named splits, filtering on the client after one read", async () => {
    const { calls, datasets } = server();
    expect(ids(await datasets.get(NAME, { rows: { split: "train" } }))).toEqual(["r1"]);
    expect(ids(await datasets.get(NAME, { rows: { split: ["train", "test"] } }))).toEqual(["r1", "r2"]);
    expect(calls).toEqual([`/team/studio/v1/datasets/${NAME}`, `/team/studio/v1/datasets/${NAME}`]);
  });

  it("keeps the rows whose input or output contains the given JSON", async () => {
    const { datasets } = server();
    expect(ids(await datasets.get(NAME, { rows: { input: { meta: { tier: "gold" } } } }))).toEqual(["r1"]);
    expect(ids(await datasets.get(NAME, { rows: { input: { meta: { tags: ["urgent"] } } } }))).toEqual(["r1"]);
    expect(ids(await datasets.get(NAME, { rows: { output: { label: "auth" } } }))).toEqual(["r2"]);
    expect(ids(await datasets.get(NAME, { rows: { input: "plain text" } }))).toEqual(["r3"]);
    expect(ids(await datasets.get(NAME, { rows: { input: { meta: { tier: "gold" } }, split: "test" } }))).toEqual([]);
  });

  it("keeps the rest of the answer and every row without a filter", async () => {
    const { datasets } = server();
    const all = await datasets.get(NAME);
    expect(ids(all)).toEqual(["r1", "r2", "r3"]);
    const some = await datasets.get(NAME, { rows: { split: "test" } });
    expect({ ...some, rows: [] }).toEqual({ protocol: "studio-datasets/1", name: NAME, location: null, rows: [] });
  });

  it("refuses a filter field it does not know before sending anything", async () => {
    const { calls, datasets } = server();
    const error = await datasets.get(NAME, { rows: { metadata: { a: 1 } } }).then(() => undefined, (caught: unknown) => caught);
    expect((error as RemoteAgentError).code).toBe("invalid_request");
    expect((error as RemoteAgentError).message).toContain("rows has no field metadata");
    expect(calls).toHaveLength(0);
  });
});

// The server refuses a request body over STUDIO_DEFAULT_MAX_BODY_BYTES (200,000 bytes) with 413 and stores nothing.
const BODY_LIMIT = STUDIO_DEFAULT_MAX_BODY_BYTES;
const bytes = (text: string | undefined) => new TextEncoder().encode(text ?? "").length;
const bigRows = (count: number, size: number) => Array.from({ length: count }, (_, index) => ({ input: { n: index, text: "t".repeat(size) } }));

describe("datasets.addRows batch size in bytes", () => {
  it("cuts batches by encoded body bytes as well as by row count, so no request is over the server's limit", async () => {
    const { calls, datasets } = bulkServer();
    const result = await datasets.addRows(NAME, bigRows(100, 3000));
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) expect(bytes(call.text)).toBeLessThanOrEqual(BODY_LIMIT);
    expect(calls.flatMap((call) => jsonl(call.text).map((line) => (line as { input: { n: number } }).input.n))).toEqual(Array.from({ length: 100 }, (_, index) => index));
    expect(result).toMatchObject({ added: 100, complete: true, errors: [], notSent: 0, batches: calls.length });
  });

  it("counts a row's bytes in UTF-8, not its characters", async () => {
    const { calls, datasets } = bulkServer();
    await datasets.addRows(NAME, Array.from({ length: 40 }, (_, index) => ({ input: { n: index, text: "é".repeat(2500) } })), { batchSize: 1000 });
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) expect(bytes(call.text)).toBeLessThanOrEqual(BODY_LIMIT);
  });

  it("refuses a row that alone is over the limit, naming its index, before anything is sent", async () => {
    const { calls, datasets } = bulkServer();
    const error = await datasets.addRows(NAME, [{ input: "fine" }, { input: "x".repeat(BODY_LIMIT) }, { input: "also fine" }]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect((error as RemoteAgentError).code).toBe("invalid_request");
    expect((error as RemoteAgentError).message).toMatch(/^rows\[1\] is \d+ bytes; a request carries at most 200000 bytes\.$/);
    expect(calls).toEqual([]);
  });
});

describe("datasets.addRows validates JSON Lines values before sending", () => {
  const refused = async (rowsGiven: unknown[], ...patterns: RegExp[]) => {
    const { calls, datasets } = bulkServer();
    const error = await datasets.addRows(NAME, rowsGiven, { batchSize: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect((error as RemoteAgentError).code).toBe("invalid_request");
    for (const pattern of patterns) expect((error as RemoteAgentError).message).toMatch(pattern);
    expect(calls).toEqual([]);
  };

  it("refuses a lone surrogate in an input, an output, a nested value and an object key", async () => {
    const surrogate = /\b(?:lone|unpaired) surrogate\b/i;
    const rule = /\b(?:UTF-8|JSON|pair)\b/i;
    await refused([{ input: "ok" }, { input: "bad\ud800" }], /\brows\[1\]\.input\b/, surrogate, rule);
    await refused([{ input: "ok", output: "bad\udc80" }], /\brows\[0\]\.output\b/, surrogate, rule);
    await refused([{ input: { list: ["fine", { deep: "\ud83d" }] } }], /\brows\[0\]\.input\.list\[1\]\.deep\b/, surrogate, rule);
    await refused([{ input: { "key\udfff": 1 } }], /\brows\[0\]\.input\[["']key\\udfff["']\]/i, surrogate, rule);
  });

  it("refuses a lone surrogate in a split as it refuses any other bad split name", async () => {
    await refused([{ input: "ok", split: "tr\ud800ain" }], /\brows\[0\]\.split\b/, /split name.*1 to 64.*starting with a letter or digit/i);
  });

  it("accepts a pair of surrogates (one character outside the BMP)", async () => {
    const { calls, datasets } = bulkServer();
    await datasets.addRows(NAME, [{ input: "pair 😀" }]);
    expect(jsonl(calls[0]!.text)).toEqual([{ input: "pair \u{1f600}" }]);
  });

  it("names the non-finite value class and path for NaN and both infinities", async () => {
    const rule = /\bJSON\b|\b(?:requires?|must be) (?:a )?finite\b/i;
    await refused([{ input: Number.NaN }], /\brows\[0\]\.input\b/, /\b(?:NaN|non[- ]?finite)\b/i, rule);
    const infinity = /\b(?:Infinity|non[- ]?finite)\b/i;
    await refused([{ input: "ok", output: { score: Number.POSITIVE_INFINITY } }], /\brows\[0\]\.output\.score\b/, infinity, rule);
    await refused([{ input: [1, Number.NEGATIVE_INFINITY] }], /\brows\[0\]\.input\[1\]/, infinity, rule);
  });

  it("names a bigint value and quotes a key containing a dot in its path", async () => {
    const bigint = /\bbigint\b/i;
    const rule = /\b(?:JSON|serializ\w*)\b/i;
    await refused([{ input: 1, output: 10n }], /\brows\[0\]\.output\b/, bigint, rule);
    await refused([{ input: "first" }, { input: { "item.list": [{ count: 10n }] } }],
      /\brows\[1\]\.input\[["']item\.list["']\]\[0\]\.count\b/, bigint, rule);
  });

  it("masks a bearer token used as a nested object key in a row diagnostic", async () => {
    const { datasets } = bulkServer();
    try {
      await datasets.addRows(NAME, [{ input: { [TOKEN]: Number.NaN } }]);
      throw new Error("Expected row validation to reject NaN.");
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteAgentError);
      const message = (error as RemoteAgentError).message;
      expect(message.includes(TOKEN)).toBe(false);
      expect(message).toMatch(/rows\[0\]\.input\["\[redacted\]"\].*non-finite/);
    }
  });

  const rawJson = (JSON as typeof JSON & { rawJSON?: (value: string) => unknown }).rawJSON;
  it.skipIf(rawJson === undefined)("rejects raw JSON fragments at their row path", async () => {
    await refused([{ input: { count: rawJson!("9007199254740993") } }], /rows\[0\]\.input\.count/, /raw JSON/i);
  });

  it.each([2 ** 53, -(2 ** 53)])("refuses the integer %s outside the safe range", async (value) => {
    await refused([{ input: "first" }, { input: 1, output: { counts: [0, value] } }],
      /\brows\[1\]\.output\.counts\[1\]/, /\binteger\b/i, /\bsafe\b/i);
  });

  it("accepts both inclusive safe integer limits without changing the JSON Lines", async () => {
    const { calls, datasets } = bulkServer();
    const given = [{ input: { counts: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER] } }];
    await datasets.addRows(NAME, given);
    expect(calls).toHaveLength(1);
    expect(jsonl(calls[0]!.text)).toEqual(given);
  });

  it("names the nested reference that creates a cycle", async () => {
    const node: { next: unknown[] } = { next: [] };
    node.next.push(node);
    await refused([{ input: "first" }, { input: { nodes: [node] } }], /\brows\[1\]\.input\.nodes\[0\]\.next\[0\]/,
      /\b(?:cycle|cyclic|circular)\b/i, /\b(?:JSON|acyclic|cannot|must not|not allowed)\b/i);
  });
});
