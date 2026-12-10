import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteInterruptResolveRequest, type RemoteInterruptResolveOptions } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
type Item = RemoteInterruptResolveRequest & { readonly interruptId: string };
const ITEMS: Item[] = [
  { interruptId: "wait /é", decision: "answer", answer: null },
  { interruptId: "approval", decision: "reject", reason: "Not approved" }
];
const ANSWER = { receipts: [{ id: "receipt-1", interruptId: "wait /é" }, { id: "receipt-2", interruptId: "approval" }] };

function fixture(status = 200, answer: unknown = ANSWER) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) });
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  } });
  // A structural view keeps these tests compilable before the method is implemented.
  const interrupts = client.interrupts as typeof client.interrupts & {
    resolveMany(items: readonly Item[], options?: RemoteInterruptResolveOptions): Promise<unknown>;
  };
  return { calls, interrupts };
}

async function refusal(operation: () => Promise<unknown>): Promise<RemoteAgentError> {
  try { await operation(); } catch (error) {
    if (error instanceof RemoteAgentError) return error;
    throw error;
  }
  throw new Error("Expected a RemoteAgentError");
}

describe("interrupts.resolveMany", () => {
  it.each([200, 202])("sends one atomic batch and preserves ordered receipts on %s", async (status) => {
    const { calls, interrupts } = fixture(status);
    expect(await interrupts.resolveMany(ITEMS, { background: true, idempotencyKey: "batch-key" })).toEqual(ANSWER);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(`${BASE}/studio/v1/interrupts/resolve`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ resolutions: ITEMS });
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("prefer")).toBe("respond-async");
    expect(headers.get("idempotency-key")).toBe("batch-key");
    expect(headers.has("cookie")).toBe(false);
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("manual");
  });

  it("omits optional headers by default and leaves decision semantics to the server", async () => {
    const { calls, interrupts } = fixture();
    const items: Item[] = [
      { interruptId: "one", decision: "approve", edits: { amount: 1 } },
      { interruptId: "two", decision: "continue" }
    ];
    const before = JSON.stringify(items);
    await interrupts.resolveMany(items);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ resolutions: items });
    expect(JSON.stringify(items)).toBe(before);
    const headers = new Headers(calls[0]!.init?.headers);
    expect(headers.has("prefer")).toBe(false);
    expect(headers.has("idempotency-key")).toBe(false);
  });

  const invalid: unknown[] = [
    undefined, null, {}, "items", 1, [], [null], [false], ["wait"], [[]], [{}],
    [{ interruptId: "", decision: "approve" }], [{ interruptId: " \t", decision: "approve" }],
    [{ interruptId: 1, decision: "approve" }], [{ interrupt_id: "wait", decision: "approve" }],
    [Object.assign(Object.create({ interruptId: "inherited" }), { decision: "approve" })],
    [ITEMS[0], { decision: "approve" }], new Array(1)
  ];
  it.each(invalid.map((value, index) => ({ value, index })))("refuses malformed batch $index before dispatch", async ({ value }) => {
    const { calls, interrupts } = fixture();
    const error = await refusal(() => interrupts.resolveMany(value as readonly Item[]));
    expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
    expect(calls).toHaveLength(0);
  });

  it.each([
    [409, "invalid_interrupt_batch"], [422, "invalid_interrupt_batch"],
    // Synthetic named owner refusal: the transport must preserve any server code.
    [403, "owner_check_refused"], [503, "service_unavailable"]
  ] as const)("preserves %s %s and never retries or falls back to single resolves", async (status, code) => {
    const details = { interruptId: "approval", reason: "not-current", receipts: [] };
    const { calls, interrupts } = fixture(status, { error: { code, message: "Batch refused", details } });
    const error = await refusal(() => interrupts.resolveMany(ITEMS, { idempotencyKey: "batch-key" }));
    expect([error.status, error.code, error.details]).toEqual([status, code, details]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BASE}/studio/v1/interrupts/resolve`);
  });
});
