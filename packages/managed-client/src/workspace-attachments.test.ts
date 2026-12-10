import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  OmegaClient,
  type OmegaRunTaskEvidence,
  type OmegaWorkspaceAttachmentManifest,
  type OmegaWorkspaceCreateConversationRequest,
  type OmegaWorkspaceFollowUpResponse
} from "./client.js";

const ITEM_ID = `sha256-${"a".repeat(64)}`;
const MANIFEST: OmegaWorkspaceAttachmentManifest = {
  itemId: ITEM_ID,
  hash: "a".repeat(64),
  title: "brief.txt",
  mediaType: "text/plain; charset=utf-8",
  bytes: 42
};

describe("workspace attachment SDK contract", () => {
  it("sends ordered Library ids on create and follow-up and returns typed manifests", async () => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
    const fetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      calls.push({ url: String(input), init });
      const url = String(input);
      const payload = url.endsWith("/messages")
        ? {
            message: {
              id: "message-2",
              conversationId: "conversation-1",
              role: "user",
              text: "Use the brief",
              at: "2026-07-14T00:00:00.000Z",
              attachments: [MANIFEST]
            },
            duplicate: false
          }
        : {
            schemaVersion: "omega-workspace/v1",
            generatedAt: "2026-07-14T00:00:00.000Z",
            conversation: {
              id: "conversation-1",
              title: "Use the brief",
              status: "active",
              mode: "agent",
              createdAt: "2026-07-14T00:00:00.000Z",
              updatedAt: "2026-07-14T00:00:00.000Z",
              costUsd: 0,
              tokens: 0
            },
            firstMessage: {
              id: "message-1",
              conversationId: "conversation-1",
              role: "user",
              text: "Use the brief",
              at: "2026-07-14T00:00:00.000Z",
              attachments: [MANIFEST]
            }
          };
      return new Response(JSON.stringify(payload), {
        status: url.endsWith("/messages") ? 202 : 201,
        headers: { "content-type": "application/json", "x-request-id": "req_test" }
      });
    });
    const omega = new OmegaClient({ apiKey: "key", baseUrl: "https://api.omega.test", fetch });
    const request: OmegaWorkspaceCreateConversationRequest = {
      input: "Use the brief",
      attachments: [{ itemId: ITEM_ID }]
    };

    const created = await omega.runs.create(request);
    const followUp = await omega.runs.steer(
      created.conversation.id,
      { input: "Use the brief", attachments: [{ itemId: ITEM_ID }] },
      { idempotencyKey: "attachment-follow-up" }
    );

    expectTypeOf(followUp).toEqualTypeOf<OmegaWorkspaceFollowUpResponse>();
    expect(created.firstMessage.attachments).toEqual([MANIFEST]);
    expect(followUp.message.attachments).toEqual([MANIFEST]);
    expect(calls.map((call) => JSON.parse(String(call.init.body)))).toEqual([request, {
      input: "Use the brief",
      attachments: [{ itemId: ITEM_ID }]
    }]);
    expect(new Headers(calls[1]!.init.headers).get("idempotency-key")).toBe("attachment-follow-up");
  });

  it("exposes attachment provenance on each run-evidence task", () => {
    const task = { attachments: [MANIFEST] } as Pick<OmegaRunTaskEvidence, "attachments">;
    expectTypeOf(task.attachments).toEqualTypeOf<readonly OmegaWorkspaceAttachmentManifest[] | undefined>();
    expect(task.attachments?.[0]?.hash).toBe(MANIFEST.hash);
  });
});
