// GatewayIdentityStoreOptions: persistence and now.
import {
  createGatewayIdentityStore,
  type IdentityLink,
  type IdentityPersistence
} from "@omega/gateway";

export async function main() {
  let rows: readonly IdentityLink[] = [];
  const persistence: IdentityPersistence = { // (1)
    load: () => rows,
    save: (next) => { rows = next; }
  };
  const identity = createGatewayIdentityStore({
    persistence,
    now: () => Date.parse("2026-09-25T09:00:00Z") // (2)
  });

  const ana = { platform: "telegram", platformUserId: "42" };
  identity.link({ ...ana, accountId: "acct-ana", userName: "ana" });
  identity.link({ ...ana, accountId: "acct-ops" }); // (3)
  const resolved = identity.resolve("telegram", "42");
  const otherPlatform = identity.resolve("slack", "42");
  const removed = identity.unlink("telegram", "42"); // (4)
  const afterUnlink = identity.resolve("telegram", "42");
  return { resolved, otherPlatform, removed, afterUnlink, rows };
}

if (process.argv[1] === import.meta.filename) await main();
