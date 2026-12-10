import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { OmegaClient, type OmegaApiPromise } from "./client.js";
import {
  OmegaWorkspaceAdminResource,
  WORKSPACE_ADMIN_CLIENT_SURFACE,
  type OmegaWorkspaceApprovalResult,
  type OmegaWorkspaceCapabilities,
  type OmegaWorkspaceConversationRatings,
  type OmegaWorkspaceForkConversationResult,
  type OmegaWorkspaceRatingsSummary,
  type OmegaWorkspaceRatingsTrajectory,
  type OmegaWorkspaceRecordRatingResult
} from "./workspace-admin.js";
import type { OmegaWorkspaceDefaultAgent as PublicOmegaWorkspaceDefaultAgent } from "./index.js";
import type { OmegaWorkspaceDefaultAgent } from "./workspace-admin.js";

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function stubFetch(body: unknown = { ok: true }): { readonly fn: typeof fetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("OmegaWorkspaceAdminResource", () => {
  it("locks exactly the seven server-only workspace operations into its surface", () => {
    expect(WORKSPACE_ADMIN_CLIENT_SURFACE.workspaceAdmin).toEqual({
      getCapabilities: { method: "GET", path: "/workspace/capabilities" },
      getRatingsSummary: { method: "GET", path: "/workspace/ratings/summary" },
      getRatingsTrajectory: { method: "GET", path: "/workspace/ratings/trajectory" },
      resolveApproval: { method: "POST", path: "/workspace/approvals/:approvalId" },
      getConversationRatings: { method: "GET", path: "/workspace/conversations/:id/rating" },
      recordConversationRating: { method: "POST", path: "/workspace/conversations/:id/rating" },
      forkConversation: { method: "POST", path: "/workspace/conversations/:id/fork" }
    });

    const paths: readonly string[] = Object.values(WORKSPACE_ADMIN_CLIENT_SURFACE.workspaceAdmin).map(({ path }) => path);
    expect(paths).toHaveLength(7);
    expect(paths.every((path) => path.startsWith("/workspace/"))).toBe(true);
    expect(paths.some((path) => path.startsWith("/gateway/") || path === "/healthz" || path === "/readyz")).toBe(false);
  });

  it("provides strong typed defaults for every response family", () => {
    const resource = new OmegaWorkspaceAdminResource(new OmegaClient({ fetch: stubFetch().fn }));

    expectTypeOf(resource.getCapabilities()).toEqualTypeOf<OmegaApiPromise<OmegaWorkspaceCapabilities>>();
    expectTypeOf<OmegaWorkspaceCapabilities["defaultAgent"]>().toEqualTypeOf<OmegaWorkspaceDefaultAgent | undefined>();
    expectTypeOf<PublicOmegaWorkspaceDefaultAgent>().toEqualTypeOf<OmegaWorkspaceDefaultAgent>();
    expectTypeOf(resource.getRatingsSummary()).toEqualTypeOf<OmegaApiPromise<OmegaWorkspaceRatingsSummary>>();
    expectTypeOf(resource.getRatingsTrajectory()).toEqualTypeOf<OmegaApiPromise<OmegaWorkspaceRatingsTrajectory>>();
    expectTypeOf(resource.resolveApproval("approval", { decision: "approve" })).toEqualTypeOf<
      OmegaApiPromise<OmegaWorkspaceApprovalResult>
    >();
    expectTypeOf(resource.getConversationRatings("conversation")).toEqualTypeOf<
      OmegaApiPromise<OmegaWorkspaceConversationRatings>
    >();
    expectTypeOf(resource.recordConversationRating("conversation", { rating: null })).toEqualTypeOf<
      OmegaApiPromise<OmegaWorkspaceRecordRatingResult>
    >();
    expectTypeOf(resource.forkConversation("conversation")).toEqualTypeOf<
      OmegaApiPromise<OmegaWorkspaceForkConversationResult>
    >();
  });

  it("returns the optional default-agent descriptor and accepts older capability responses without it", async () => {
    const baseCapabilities = {
      schemaVersion: "omega-workspace/v1" as const,
      available: true,
      features: {
        streaming: true,
        approvals: true,
        society: true,
        planner: true,
        agents: true,
        autonomy: "auto" as const
      },
      generatedAt: "2026-07-23T00:00:00.000Z"
    } satisfies OmegaWorkspaceCapabilities;

    const legacy = new OmegaWorkspaceAdminResource(new OmegaClient({ fetch: stubFetch(baseCapabilities).fn }));
    await expect(legacy.getCapabilities()).resolves.toEqual(baseCapabilities);

    const current = new OmegaWorkspaceAdminResource(
      new OmegaClient({
        fetch: stubFetch({
          ...baseCapabilities,
          defaultAgent: { id: "workspace-agent-account-1", name: "Workspace Agent" }
        }).fn
      })
    );
    await expect(current.getCapabilities()).resolves.toMatchObject({
      defaultAgent: { id: "workspace-agent-account-1", name: "Workspace Agent" }
    });
  });

  it("issues all seven live stub requests with exact methods, encoded paths, and bodies", async () => {
    const { fn, calls } = stubFetch();
    const resource = new OmegaWorkspaceAdminResource(
      new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn, maxRetries: 0 })
    );

    await resource.getCapabilities();
    await resource.getRatingsSummary();
    await resource.getRatingsTrajectory();
    await resource.resolveApproval("approval/1", { decision: "deny", reason: "Policy mismatch" });
    await resource.getConversationRatings("conversation/1");
    await resource.recordConversationRating("conversation two", { rating: null, messageId: "message/2" });
    await resource.forkConversation("conversation?three", { upToMessageId: "message/3" });

    expect(calls.map(({ url, init }) => [init.method, url])).toEqual([
      ["GET", "https://api.omega.test/workspace/capabilities"],
      ["GET", "https://api.omega.test/workspace/ratings/summary"],
      ["GET", "https://api.omega.test/workspace/ratings/trajectory"],
      ["POST", "https://api.omega.test/workspace/approvals/approval%2F1"],
      ["GET", "https://api.omega.test/workspace/conversations/conversation%2F1/rating"],
      ["POST", "https://api.omega.test/workspace/conversations/conversation%20two/rating"],
      ["POST", "https://api.omega.test/workspace/conversations/conversation%3Fthree/fork"]
    ]);
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ decision: "deny", reason: "Policy mismatch" });
    expect(JSON.parse(String(calls[5]!.init.body))).toEqual({ rating: null, messageId: "message/2" });
    expect(JSON.parse(String(calls[6]!.init.body))).toEqual({ upToMessageId: "message/3" });
  });

  it("propagates mutation request options without weakening body typing", async () => {
    const { fn, calls } = stubFetch({ approvalId: "approval", decision: "approve", at: "2026-07-10T00:00:00.000Z" });
    const resource = new OmegaWorkspaceAdminResource(
      new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn, maxRetries: 2 })
    );
    const controller = new AbortController();

    await resource.resolveApproval(
      "approval",
      { decision: "approve", idempotencyKey: "approval-once" },
      {
        idempotencyKey: "approval-once",
        signal: controller.signal,
        maxRetries: 0,
        headers: { "x-omega-trace": "release" }
      }
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.signal).toBe(controller.signal);
    expect(calls[0]!.init.headers).toMatchObject({
      "idempotency-key": "approval-once",
      "x-omega-trace": "release"
    });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      decision: "approve",
      idempotencyKey: "approval-once"
    });
  });

  it("mirrors a body retry key into the header and rejects mismatched key locations before transport", async () => {
    const { fn, calls } = stubFetch();
    const resource = new OmegaWorkspaceAdminResource(
      new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn, maxRetries: 0 })
    );

    await resource.resolveApproval("approval", {
      decision: "deny",
      reason: "Policy mismatch",
      idempotencyKey: "decision-1"
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.headers).toMatchObject({ "idempotency-key": "decision-1" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      decision: "deny",
      reason: "Policy mismatch",
      idempotencyKey: "decision-1"
    });

    expect(() =>
      resource.resolveApproval(
        "approval",
        { decision: "approve", idempotencyKey: "body-key" },
        { idempotencyKey: "header-key" }
      )
    ).toThrow("must match");
    expect(calls).toHaveLength(1);

    expect(() =>
      resource.resolveApproval("approval", { decision: "approve", idempotencyKey: " padded " })
    ).toThrow("canonical non-empty text");
    expect(calls).toHaveLength(1);
  });
});
