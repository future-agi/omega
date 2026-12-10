import { STUDIO_OPERATIONS, studioOpenApiDocument } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { decideServeRequest, serveActionOf, serveIsStampingDecision, serveRefusalOf, serveSecondActionOf, serveStampsNewThread, type ServeAuthRequest } from "./actions.js";

const request = (extra: Partial<ServeAuthRequest>): ServeAuthRequest => ({
  resource: "threads", action: "create", operationId: "seedThread", method: "POST", pathname: "/studio/v1/threads/t1/seed", principal: { kind: "token" }, ...extra
});
const deny = () => ({ allow: false, status: 403, reason: "no" }) as const;
const allow = () => ({ allow: true }) as const;

describe("serve seeds a thread", () => {
  it("STUDIO-THREAD-SEED-AUTH decides seedThread as threads:create (as copyThread and importThread) and then runs:create (as updateThreadState)", async () => {
    expect(STUDIO_OPERATIONS.some((operation) => operation.operationId === "seedThread")).toBe(true);
    expect(serveActionOf("seedThread")).toEqual({ resource: "threads", action: "create" });
    expect(serveSecondActionOf("seedThread")).toEqual({ resource: "runs", action: "create" });
    expect(serveRefusalOf("seedThread")).toBeUndefined();
    // It writes into a thread that exists: it never stamps one.
    expect(serveStampsNewThread("seedThread")).toBe(false);
    expect(serveIsStampingDecision(request({}))).toBe(false);
    expect(await decideServeRequest({ "threads:create": deny, "runs:create": allow }, request({}))).toEqual({ allow: false, status: 403, reason: "no" });
    expect(await decideServeRequest({ "threads:create": allow, "runs:create": deny }, request({ resource: "runs" }))).toEqual({ allow: false, status: 403, reason: "no" });
    expect(await decideServeRequest({ "threads:create": allow, "runs:create": allow }, request({}))).toEqual({ allow: true });
    const paths = studioOpenApiDocument({ mode: "serve" }).paths as Record<string, Record<string, Record<string, unknown>>>;
    const post = paths["/studio/v1/threads/{threadId}/seed"]?.post;
    expect(Object.hasOwn(post ?? {}, "x-omega-serve-refused")).toBe(false);
    expect(post?.requestBody).toBeDefined();
  });
});
