// The scope tree and the ACL on their own: inheritance is opt-in per grant, a later grant that
// omits `inherited` keeps the earlier flag, and every decision carries its reason.
import { createMemoryAcl, createMemoryScopeTree, type MemoryRight } from "@omega/memory";

export async function main() {
  const tree = createMemoryScopeTree();
  const alice = "org:acme/team:eng/member:alice";
  for (const path of ["org:acme", "org:acme/team:eng", alice, "org:acme/team:sales"]) {
    tree.addNode({ path }); // (1)
  }

  const acl = createMemoryAcl();
  const by = { grantedBy: "owner", grantedAt: "2026-09-01T00:00:00.000Z" }; // (2)
  acl.grant({ node: "org:acme", principalId: "alice", rights: ["read"], inherited: true, ...by });
  acl.grant({ node: "org:acme/team:eng", principalId: "alice", rights: ["write"], ...by }); // (3)

  const check = (who: string, right: MemoryRight, node: string) => {
    const decision = acl.evaluate(tree, who, node, right);
    const verdict = decision.allowed ? "allow" : "deny";
    console.log(`${who} ${right} ${node}: ${verdict} (${decision.reason})`);
    return decision;
  };
  check("alice", "read", alice);
  check("alice", "write", "org:acme/team:eng");
  check("alice", "write", alice);
  check("bob", "read", "org:acme");

  acl.grant({ node: "org:acme", principalId: "alice", rights: ["consolidate"], ...by }); // (4)
  check("alice", "read", "org:acme/team:sales");
  acl.revoke("org:acme", "alice", ["read"]); // (5)
  check("alice", "read", "org:acme/team:sales");
  return acl.listGrants();
}

if (process.argv[1] === import.meta.filename) await main();
