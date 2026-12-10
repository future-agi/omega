// node, principalId, rights, inherited, grantedBy and grantedAt: what acl.grant takes. A second
// grant to the same principal on the same node adds rights; only an explicit inherited changes
// inheritance.
import { ManagedMemoryError, createMemoryAcl, createMemoryScopeTree } from "@omega/memory";

export async function main() {
  const tree = createMemoryScopeTree();
  for (const path of ["org:acme", "org:acme/team:ops"]) tree.addNode({ path });
  const acl = createMemoryAcl();
  const node = "org:acme";
  const grant = (rights: ("read" | "write")[], grantedAt: string, inherited?: boolean) =>
    acl.grant({
      node,
      principalId: "lee",
      rights,
      ...(inherited === undefined ? {} : { inherited }), // (1)
      grantedBy: "admin@acme", // (2)
      grantedAt
    });
  const reaches = () => acl.evaluate(tree, "lee", "org:acme/team:ops", "read").allowed;

  const first = grant(["read"], "2026-09-01T09:00:00.000Z", true);
  const reachAfterFirst = reaches();
  const second = grant(["write"], "2026-09-02T09:00:00.000Z"); // (3)
  const reachAfterSecond = reaches();
  const third = grant(["read"], "2026-09-03T09:00:00.000Z", false); // (4)
  const reachAfterThird = reaches();

  const refused: string[] = [];
  const at = { grantedBy: "admin@acme", grantedAt: "2026-09-04T09:00:00.000Z" };
  const bad = [{ principalId: " ", rights: ["read"] }, { principalId: "lee", rights: [] }] as const;
  for (const input of bad) {
    try {
      acl.grant({ node, ...input, ...at });
    } catch (error) {
      if (!(error instanceof ManagedMemoryError)) throw error;
      refused.push(error.code); // (5)
    }
  }
  const summary = (g: typeof first) =>
    `${g.rights.join("+")} inherited=${g.inherited} at ${g.grantedAt}`;
  return {
    grants: [first, second, third].map(summary),
    reaches: [reachAfterFirst, reachAfterSecond, reachAfterThird],
    refused
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
