// An authorize that names the caller's principal, on the fleet request handlers. One options object serves the
// registry and the ledger: the registry publishes only under the caller's own authorNode, with every id under its own
// prefix, the ones it gives and the ones the registry assigns (the answer carries the stored id, and an id under
// another node's prefix is refused), and the ledger, which has no field that names a caller, admits it. Called
// in-process.
import {
  createCapabilityRegistryHttpHandler,
  createInMemoryCapabilityRegistry,
  createLedgerHttpHandler,
  createSelfImprovementLedger,
  type CapabilityHandlerOptions
} from "@omega/core";

// Each node holds its own key; in production a gateway in front of the handlers sets this header.
const nodes = new Map([["key-node-a", "node-a"], ["key-node-b", "node-b"]]);

export async function main() {
  const fleet: CapabilityHandlerOptions = {
    tenantId: "acme", // the one tenant these objects serve
    authorize: (req) => {
      const headers: Readonly<Record<string, string>> = req.headers ?? {};
      const key = Object.hasOwn(headers, "x-node-key") ? headers["x-node-key"] : undefined;
      const principal = key === undefined ? undefined : nodes.get(key);
      return principal === undefined ? false : { principal, tenantId: "acme" }; // (1)
    }
  };
  const store = createInMemoryCapabilityRegistry();
  const registry = createCapabilityRegistryHttpHandler(store, fleet);
  const publish = async (key: string, body: Record<string, unknown>) => {
    const reply = await registry({ method: "POST", path: "/capability/publish", body, headers: { "x-node-key": key } });
    if (reply.status === 200) return `200, stored as ${(reply.body as { id: string }).id}`;
    return `${reply.status} ${(reply.body as { error: string }).error}`;
  };
  const tool = { name: "csv-parser", kind: "tool", payload: "parse.mjs", fitness: 0.8 };

  const lines: string[] = [];
  lines.push(`node-a as node-b: ${await publish("key-node-a", { ...tool, authorNode: "node-b" })}`); // (2)
  lines.push(`node-a as node-a, no id: ${await publish("key-node-a", { ...tool, authorNode: "node-a" })}`); // (3)
  const plain = { ...tool, name: "json-repair", id: "cap-1" };
  lines.push(`node-b, no authorNode, a plain id: ${await publish("key-node-b", plain)}`); // (4)
  const taken = { ...tool, name: "json-repair", id: "node-a/cap-1" }; // the id node-a's tool is stored under
  lines.push(`node-b, node-a's id: ${await publish("key-node-b", taken)}`); // (5)
  lines.push(`stored: ${(await store.list()).map((c) => `${c.id} ${c.name} by ${c.authorNode}`).join(", ")}`);

  const ledger = createLedgerHttpHandler(createSelfImprovementLedger(), fleet); // (6)
  const summary = async (headers: Record<string, string>) =>
    (await ledger({ method: "POST", path: "/ledger/summary", headers })).status;
  lines.push(`ledger: with a key ${await summary({ "x-node-key": "key-node-a" })}, without one ${await summary({})}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
