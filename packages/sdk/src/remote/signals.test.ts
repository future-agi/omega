// Every assistant request, run read and run state read takes an optional { signal }: read as an own field, refused
// when it is not an AbortSignal before any request, and passed to the request otherwise. A fake fetch records the
// complete request; no deployment or external API is used.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteFetch } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";

interface Call { readonly url: string; readonly init: RequestInit | undefined }

function recorder() {
  const calls: Call[] = [];
  const fetch: RemoteFetch = async (url, init) => {
    calls.push({ url, init });
    if (init?.signal?.aborted === true) throw init.signal.reason;
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}

const BODY = { config: { model: "m" } };

type Invoke = (client: ReturnType<typeof connect>, options: unknown) => Promise<unknown>;
const METHODS: ReadonlyArray<readonly [string, string, string, Invoke]> = [
  ["assistants.list", "GET", "/studio/v1/entries/e%201/presets", (c, o) => c.assistants.list("e 1", o as never)],
  ["assistants.get", "GET", "/studio/v1/presets/a%201", (c, o) => c.assistants.get("a 1", o as never)],
  ["assistants.create", "POST", "/studio/v1/entries/e%201/presets", (c, o) => c.assistants.create("e 1", { name: "n", ...BODY } as never, o as never)],
  ["assistants.createVersion", "POST", "/studio/v1/presets/a%201/versions", (c, o) => c.assistants.createVersion("a 1", BODY as never, o as never)],
  ["assistants.activate", "POST", "/studio/v1/presets/a%201/activate", (c, o) => c.assistants.activate("a 1", 2, o as never)],
  ["assistants.setLatest", "POST", "/studio/v1/presets/a%201/activate", (c, o) => c.assistants.setLatest("a 1", 2, o as never)],
  ["assistants.diff", "GET", "/studio/v1/presets/a%201/diff?from=1&to=2", (c, o) => c.assistants.diff("a 1", 1, 2, o as never)],
  ["assistants.setDefault", "POST", "/studio/v1/entries/e%201/presets/default", (c, o) => c.assistants.setDefault("e 1", "a 1", o as never)],
  ["assistants.delete", "DELETE", "/studio/v1/presets/a%201", (c, o) => c.assistants.delete("a 1", o as never)],
  ["runs.get", "GET", "/studio/v1/runs/r%201", (c, o) => c.runs.get("r 1", o as never)],
  ["runs.state", "GET", "/studio/v1/runs/r%201/state", (c, o) => c.runs.state("r 1", o as never)]
];

describe.each(METHODS)("%s signal", (name, method, path, invoke) => {
  // setDefault sends its POST, then reads the entry's catalog with the same signal.
  const sent = name === "assistants.setDefault" ? 2 : 1;
  it("passes a live signal to the request, once, with the same method and path", async () => {
    const { calls, fetch } = recorder();
    const controller = new AbortController();
    await invoke(connect(BASE, { token: TOKEN, fetch }), { signal: controller.signal });
    expect(calls).toHaveLength(sent);
    expect(calls[0]!.url).toBe(`${BASE}${path}`);
    expect(calls[0]!.init?.method).toBe(method);
    for (const call of calls) expect(call.init?.signal).toBe(controller.signal);
  });

  it("rejects with the caller's reason when the signal has already fired, and sends nothing", async () => {
    const { calls, fetch } = recorder();
    const controller = new AbortController();
    const reason = new Error("stopped by the caller");
    controller.abort(reason);
    await expect(invoke(connect(BASE, { token: TOKEN, fetch }), { signal: controller.signal })).rejects.toBe(reason);
    expect(calls.every((call) => call.init?.signal?.aborted === true)).toBe(true);
  });

  it("refuses a signal that is not an AbortSignal before any request", async () => {
    const { calls, fetch } = recorder();
    const client = connect(BASE, { token: TOKEN, fetch });
    for (const fake of [{ aborted: false }, "signal", 1, { aborted: true, addEventListener() {} }]) {
      const error = await invoke(client, { signal: fake }).then(() => null, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(RemoteAgentError);
      expect((error as RemoteAgentError).code).toBe("invalid_request");
    }
    expect(calls).toHaveLength(0);
  });

  it("ignores an inherited signal and sends no signal when none is given", async () => {
    const { calls, fetch } = recorder();
    const client = connect(BASE, { token: TOKEN, fetch });
    await invoke(client, Object.create({ signal: new AbortController().signal }));
    await invoke(client, undefined);
    await invoke(client, {});
    expect(calls).toHaveLength(3 * sent);
    for (const call of calls) expect(call.init?.signal).toBeUndefined();
  });

  it("reads the signal field once", async () => {
    const { fetch } = recorder();
    let reads = 0;
    const controller = new AbortController();
    const options = Object.defineProperty({}, "signal", { enumerable: true, get() { reads += 1; return controller.signal; } });
    await invoke(connect(BASE, { token: TOKEN, fetch }), options).catch(() => undefined);
    expect(reads).toBeLessThanOrEqual(1);
  });
});

describe("store timestamps", () => {
  const stored = (extra = {}) => ({ namespace: ["u"], key: "k", value: { a: 1 }, expiresAt: null, created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-02T00:00:00.000Z", ...extra });
  const answering = (body: unknown): RemoteFetch => async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  it("adds createdAt and updatedAt beside created_at and updated_at on read and write", async () => {
    const client = connect(BASE, { token: TOKEN, fetch: answering(stored()) });
    for (const item of [await client.store.getItem(["u"], "k"), await client.store.putItem(["u"], "k", { a: 1 })]) {
      expect(item).toMatchObject({
        created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-02T00:00:00.000Z",
        createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z"
      });
    }
  });

  it("adds them to every search match and keeps null for an item without stamps", async () => {
    const client = connect(BASE, { token: TOKEN, fetch: answering({ mode: "list", items: [
      stored({ score: null }), stored({ key: "old", created_at: null, updated_at: null, score: null })
    ] }) });
    const result = await client.store.searchItems(["u"]);
    expect(result.items[0]).toMatchObject({ createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", score: null });
    expect(result.items[1]).toMatchObject({ createdAt: null, updatedAt: null, created_at: null, updated_at: null });
    expect(result.mode).toBe("list");
  });

  it("leaves an answer that is not an item untouched", async () => {
    const client = connect(BASE, { token: TOKEN, fetch: answering({ mode: "list", items: [] }) });
    expect((await client.store.searchItems(["u"])).items).toEqual([]);
  });
});
