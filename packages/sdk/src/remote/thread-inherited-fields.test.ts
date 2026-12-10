// The thread list, search and count read values, extract, ids and select as own fields of the filter: names that
// only exist on Object.prototype send nothing.
import { describe, expect, it } from "vitest";
import { connect } from "./index.js";

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

async function withPrototype(values: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  for (const [key, value] of Object.entries(values)) Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
  try { await run(); } finally { for (const key of Object.keys(values)) Reflect.deleteProperty(Object.prototype, key); }
}

describe("threads list, search and count: inherited values, extract, ids and select", () => {
  it("send nothing for names that only the prototype carries", async () => {
    const urls: string[] = [];
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      urls.push(String(input) + (init?.body === undefined ? "" : ` ${String(init.body)}`));
      return json({ threads: [], total: 0, nextOffset: null, count: 0 });
    };
    const client = connect("https://agent.example/team", { token: "test-token", fetch });
    await withPrototype({ values: { x: 1 }, ids: ["t1"], select: ["name"], extract: { a: "b" } }, async () => {
      await client.threads.list({});
      await client.threads.search({});
      expect(await client.threads.count({})).toBe(0);
    });
    expect(urls).toHaveLength(3);
    for (const url of urls) {
      for (const name of ["values", "extract", "ids", "select"]) { expect(url).not.toContain(`${name}=`); expect(url).not.toContain(`"${name}"`); }
    }
  });
});
