import { STUDIO_OPERATIONS, studioOpenApiDocument } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { decideServeRequest, serveActionOf, serveRefusalOf, serveThreadStampOf, type ServeAuthRequest } from "./actions.js";

describe("serve imports a thread", () => {
  it("offers importThread as a threads:create a handler decides, stamps it, and leaves it unmarked in the serve document", async () => {
    expect(STUDIO_OPERATIONS.some((operation) => operation.operationId === "importThread")).toBe(true);
    const action = serveActionOf("importThread");
    expect(action).toEqual({ resource: "threads", action: "create" });
    expect(serveRefusalOf("importThread")).toBeUndefined();
    const request: ServeAuthRequest = {
      ...action!, operationId: "importThread", method: "POST", pathname: "/studio/v1/threads/import", principal: { kind: "token" }
    };
    const deny = () => ({ allow: false, status: 403, reason: "no" }) as const;
    expect(await decideServeRequest({ "threads:create": deny }, request)).toEqual({ allow: false, status: 403, reason: "no" });
    expect(await decideServeRequest({ "threads:create": () => ({ allow: true }) as const }, request)).toEqual({ allow: true });
    const stamp = serveThreadStampOf("importThread", { allow: true, metadata: { owner: "a" } });
    expect({ ...stamp }).toEqual({ owner: "a" });
    const paths = studioOpenApiDocument({ mode: "serve" }).paths as Record<string, Record<string, Record<string, unknown>>>;
    const post = paths["/studio/v1/threads/import"]?.post;
    expect(Object.hasOwn(post ?? {}, "x-omega-serve-refused")).toBe(false);
    expect(post?.requestBody).toBeDefined();
    expect(Object.keys(post?.responses as object)).toContain("201");
  });
});
