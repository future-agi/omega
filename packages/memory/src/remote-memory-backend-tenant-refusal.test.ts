/**
 * The multi-tenant refusal is the reply a caller gets, so it never names another tenant: the caller's own tenant and a
 * fixed phrase only. The tenant being served goes to the server-side `onError` hook, never into the 500 body.
 */
import { describe, expect, it } from "vitest";
import { Bm25MemoryBackend } from "./memory-backend.js";
import { createMemoryBackendHttpHandler } from "./remote-memory-backend.js";

const STORE = { method: "POST", path: "/memory/stats", body: {} };

function shared() {
  const logged: unknown[] = [];
  const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), {
    token: "gateway-token",
    authorize: (req) => {
      const tenant = req.headers?.["x-tenant"];
      return tenant === undefined ? true : { tenant };
    },
    onError: (error: unknown) => { logged.push(error); }
  });
  const as = (tenant?: string) => ({ authorization: "Bearer gateway-token", ...(tenant === undefined ? {} : { "x-tenant": tenant }) });
  return { handler, logged, as };
}

describe("the multi-tenant refusal never names another tenant", () => {
  it("(a) a caller refused because the backend serves acme sees no acme in the 500 body, and onError receives the serving tenant", async () => {
    const { handler, logged, as } = shared();
    expect((await handler({ ...STORE, headers: as("acme") })).status).toBe(200);
    const refused = await handler({ ...STORE, headers: as("globex") });
    expect(refused.status).toBe(500);
    const text = JSON.stringify(refused.body);
    expect(text).not.toContain("acme");
    expect(text).toContain("globex");
    expect((refused.body as { error: string }).error).toMatch(/already serves a different tenant/);
    expect(logged).toHaveLength(1);
    expect((logged[0] as { serving?: unknown }).serving).toBe("acme");
  });

  it("(a2) a third tenant's refusal names neither acme nor globex", async () => {
    const { handler, as } = shared();
    await handler({ ...STORE, headers: as("acme") });
    await handler({ ...STORE, headers: as("globex") });
    const refused = await handler({ ...STORE, headers: as("initech") });
    const text = JSON.stringify(refused.body);
    expect(text).not.toMatch(/acme|globex/);
    expect(text).toContain("initech");
  });

  it("(a3) a caller without a tenant and a named caller get the same fixed phrase", async () => {
    const { handler, logged, as } = shared();
    await handler({ ...STORE, headers: as("acme") });
    const anonymous = await handler({ ...STORE, headers: as() });
    expect((anonymous.body as { error: string }).error).toMatch(/already serves a different tenant/);
    expect(JSON.stringify(anonymous.body)).not.toContain("acme");
    expect((logged[0] as { serving?: unknown }).serving).toBe("acme");
  });
});
