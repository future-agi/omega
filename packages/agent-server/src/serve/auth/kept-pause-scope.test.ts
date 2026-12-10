// K3c item 2 (fi-security K3-A1), the front's half: a kept stateless pause is a thread row stamped with the creating
// decision's scope (what packages/studio threads/kept-pause-thread.ts writes, proven over Studio HTTP in
// kept-pause-serve-http.test.ts). Through the real resource resolver and decideServeRequest, a principal of another
// workspace or another org is refused to read, answer (resume the run), cancel or delete it, and the owner is allowed.
// Fixture class: the row is seeded in the shape Studio writes; no bridge child runs here.
import { StudioDevStore } from "@omega/studio";
import { studioOpenApiDocument } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { decideServeRequest, serveActionOf, type ServeAuthRequest } from "./actions.js";
import { bindThreadResourceAuth } from "./thread-resources.js";

const cleanups: Array<() => unknown> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const at = "2026-01-01T00:00:00.000Z";
const RUN = "6f1c1f0e-0000-4000-8000-000000000001";
const METADATA = { workspace: "ws-a", org: "org-a", "omega:stamped": ["org", "workspace"] };

function route(operationId: string, method: string): string {
  const paths = studioOpenApiDocument().paths as Record<string, Record<string, { operationId?: string }>>;
  const template = Object.entries(paths).find(([, methods]) => methods[method]?.operationId === operationId)?.[0];
  expect(template, operationId).toBeDefined();
  return template!.replace(/\{(?:threadId|runId)\}/, encodeURIComponent(RUN));
}
const principalOf = (workspace: string, org: string) => ({ kind: "user", id: `${org}/${workspace}`, workspace, org }) as unknown as ServeAuthRequest["principal"];

async function decide(operationId: string, method: string, workspace: string, org: string, metadata: Record<string, unknown> = METADATA): Promise<{ allow: boolean }> {
  const store = await StudioDevStore.open({ location: ":memory:" });
  cleanups.push(() => store.close());
  // The shape a stateless run's kept pause has after Studio links it: a stamped thread row named by the run id, the run linked to it.
  store.threads.create({ id: RUN, name: RUN, entryId: "graph", metadata, createdAt: at, updatedAt: at });
  store.threads.link({ runId: RUN, threadId: RUN, entryId: "graph", createdAt: at });
  const auth = bindThreadResourceAuth({ "*": request => {
    const context = request.resourceContext as { kind: string; state?: string; metadata?: Record<string, unknown> } | undefined;
    const principal = request.principal as unknown as { workspace?: string; org?: string };
    return context !== undefined && context.state !== undefined && ["found", "linked"].includes(context.state) && context.metadata !== undefined
      && Object.hasOwn(context.metadata, "workspace") && context.metadata.workspace === principal.workspace
      && Object.hasOwn(context.metadata, "org") && context.metadata.org === principal.org
      ? { allow: true } : { allow: false, status: 403, reason: "Scope required" };
  } }, store)!;
  const request = { ...serveActionOf(operationId)!, operationId, method, pathname: route(operationId, method.toLowerCase()), principal: principalOf(workspace, org) } as ServeAuthRequest;
  const decision = await decideServeRequest(auth, request);
  return { allow: decision.allow };
}

const OPERATIONS: ReadonlyArray<readonly [string, string]> = [["getThread", "GET"], ["deleteThread", "DELETE"], ["getRun", "GET"], ["resumeRun", "POST"], ["cancelRun", "POST"]];
it.each(OPERATIONS)("K3C-FRONT-SCOPE: %s on a kept pause is allowed for its own workspace and org only", async (operationId, method) => {
  expect((await decide(operationId, method, "ws-a", "org-a")).allow, "owner").toBe(true);
  expect((await decide(operationId, method, "ws-b", "org-a")).allow, "other workspace").toBe(false);
  expect((await decide(operationId, method, "ws-a", "org-b")).allow, "other org").toBe(false);
});

// K3d (c): defense in depth. A kept pause's thread row that carries NO stamp (metadata without the scope keys) is refused to every
// caller by a scope-matching policy, owner or not; the front never reads it as "unrestricted".
it.each(OPERATIONS)("K3D-UNSTAMPED-ROW-REFUSED: %s on an unstamped kept row is refused to a non-owner by a scope policy", async (operationId, method) => {
  expect((await decide(operationId, method, "ws-b", "org-a", {})).allow).toBe(false);
  expect((await decide(operationId, method, "ws-a", "org-a", {})).allow).toBe(false);
});
