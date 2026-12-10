import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { OmegaClient, type OmegaWorkspaceCreateConversationRequest, type OmegaWorkspaceFollowUpRequest } from "./client.js";

describe("workspace conversation model SDK contract", () => {
  it("sends the chosen model on create and follow-up and exposes the stored choice", async () => {
    const bodies: unknown[] = [];
    const fetch = vi.fn(async (_url: unknown, init: RequestInit = {}) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ conversation: { id: "chat-1", modelId: "model-a", modelOrgId: "org-a", modelSelectionAllowed: true } }),
        { status: 201, headers: { "content-type": "application/json" } });
    });
    const omega = new OmegaClient({ apiKey: "test", baseUrl: "https://omega.test", fetch });
    const create = { input: "Hello", messageMode: "chat", modelId: "model-a" } satisfies OmegaWorkspaceCreateConversationRequest;
    const next = { input: "Continue", mode: "chat", modelId: "model-b" } satisfies OmegaWorkspaceFollowUpRequest;
    const created = await omega.runs.create(create);
    await omega.runs.steer(created.conversation.id, next, { idempotencyKey: "next-model" });
    await omega.runs.steer(created.conversation.id, { input: "Inherit choice" }, { idempotencyKey: "inherited-model" });
    expect(bodies).toEqual([create, next, { input: "Inherit choice" }]);
    expectTypeOf(created.conversation.modelId).toEqualTypeOf<string | undefined>();
    expectTypeOf(created.conversation.modelOrgId).toEqualTypeOf<string | undefined>();
    expectTypeOf(created.conversation.modelSelectionAllowed).toEqualTypeOf<boolean | undefined>();
    expect(created.conversation).toMatchObject({ modelId: "model-a", modelOrgId: "org-a" });
  });
});
