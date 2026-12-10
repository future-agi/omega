// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run: fails the typecheck when
// RemoteThreadQuery.sort drifts from the protocol's StudioThreadSort (GET /studio/v1/threads sort=id|status).
import type { StudioThreadSort } from "@omega/studio-protocol";
import type { RemoteAgentClient, RemoteThreadQuery, RemoteThreadSearchQuery } from "../src/index.js";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const sortMatchesProtocol: Same<NonNullable<RemoteThreadQuery["sort"]>, StudioThreadSort> = true;
export const byId: RemoteThreadQuery = { sort: "id", order: "desc" };
export const byStatus: RemoteThreadQuery = { sort: "status", limit: 10 };
// threads.search keeps its own three sorts (its runtime check refuses the rest).
export const searchSorts: Same<NonNullable<RemoteThreadSearchQuery["sortBy"]>, "updatedAt" | "createdAt" | "name"> = true;

export async function listSorted(client: RemoteAgentClient) {
  await client.threads.list({ sort: "id" });
  await client.threads.list({ sort: "status", order: "asc" });
}
