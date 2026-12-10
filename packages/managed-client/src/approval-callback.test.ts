import { createHmac } from "node:crypto";

import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  OMEGA_WORKSPACE_APPROVAL_CALLBACK_MAX_BODY_BYTES,
  OmegaWorkspaceApprovalCallbackError,
  sendWorkspaceApprovalDecisionCallback,
  workspaceApprovalCallbackPath,
  workspaceApprovalCallbackSignaturePayload,
  type OmegaApprovalRequestedWebhookEnvelope,
  type OmegaWorkspaceApprovalDecisionCallbackInput,
  type OmegaWorkspaceApprovalDecisionCallbackReceipt,
  type OmegaWorkspaceApprovalRequested,
  type OmegaWorkspaceApprovalRequestedWebhookEnvelope,
  type OmegaWorkspaceApprovalResolved,
  type OmegaWorkspaceApprovalResolvedWebhookEnvelope
} from "./approval-callback.js";

const SECRET = "approval-callback-signing-secret";
const NOW_MS = Date.parse("2026-07-11T18:00:00.000Z");
const TIMESTAMP = String(NOW_MS / 1_000);
const INPUT: OmegaWorkspaceApprovalDecisionCallbackInput = {
  approvalId: "approval/1",
  scope: { kind: "tenant", accountId: "account-1", orgId: "org-1" },
  subscriptionId: "subscription-1",
  deliveryId: "delivery-1",
  requestEventId: "event-1",
  decisionId: "decision-1",
  decision: "approve",
  reason: "release checks passed"
};

function receipt(overrides: Partial<OmegaWorkspaceApprovalDecisionCallbackReceipt> = {}): OmegaWorkspaceApprovalDecisionCallbackReceipt {
  return {
    schemaVersion: "omega-approval-callback/v1",
    status: "applied",
    duplicate: false,
    receiptDuplicate: false,
    decisionDuplicate: false,
    approvalId: INPUT.approvalId,
    decisionId: INPUT.decisionId,
    requestEventId: INPUT.requestEventId,
    deliveryId: INPUT.deliveryId,
    decision: INPUT.decision,
    approver: `webhook:${INPUT.subscriptionId}`,
    acceptedAt: "2026-07-11T18:00:00.000Z",
    decidedAt: "2026-07-11T18:00:01.000Z",
    callbackReceiptId: "callback-receipt-1",
    request_id: `req_${"a".repeat(32)}`,
    ...overrides
  };
}

function jsonFetch(value: unknown, status = 200): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" }
    })) as unknown as typeof fetch;
}

describe("sendWorkspaceApprovalDecisionCallback", () => {
  it("serializes once, signs the exact transmitted bytes, and sends no Bearer credential", async () => {
    const fetchStub = jsonFetch(receipt()) as ReturnType<typeof vi.fn> & typeof fetch;

    await expect(
      sendWorkspaceApprovalDecisionCallback(INPUT, {
        baseUrl: "https://api.omega.test",
        signingSecret: SECRET,
        fetch: fetchStub,
        now: () => NOW_MS
      })
    ).resolves.toEqual(receipt());

    expect(fetchStub).toHaveBeenCalledTimes(1);
    const [url, init] = fetchStub.mock.calls[0] as [string, RequestInit];
    const canonicalPath = "/workspace/approvals/approval%2F1/callback";
    expect(url).toBe(`https://api.omega.test${canonicalPath}`);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("idempotency-key")).toBe(INPUT.decisionId);
    expect(headers.get("x-omega-signature-timestamp")).toBe(TIMESTAMP);

    const rawBody = String(init.body);
    expect(rawBody).toBe(
      JSON.stringify({
        schemaVersion: "omega-approval-callback/v1",
        scope: INPUT.scope,
        channelId: "managed-runs",
        subscriptionId: INPUT.subscriptionId,
        deliveryId: INPUT.deliveryId,
        requestEventId: INPUT.requestEventId,
        decisionId: INPUT.decisionId,
        decision: INPUT.decision,
        reason: INPUT.reason
      })
    );
    const expectedPayload = `v1\n${TIMESTAMP}\n${INPUT.decisionId}\nPOST\n${canonicalPath}\n${rawBody}`;
    expect(workspaceApprovalCallbackSignaturePayload(TIMESTAMP, INPUT.decisionId, canonicalPath, rawBody)).toBe(
      expectedPayload
    );
    expect(headers.get("x-omega-signature-256")).toBe(
      `sha256=${createHmac("sha256", SECRET).update(expectedPayload).digest("hex")}`
    );
  });

  it("accepts only a receipt whose durable replay flags and request bindings are exact", async () => {
    const duplicate = receipt({
      status: "duplicate",
      duplicate: true,
      receiptDuplicate: true,
      decisionDuplicate: true
    });
    await expect(
      sendWorkspaceApprovalDecisionCallback(INPUT, {
        baseUrl: new URL("https://api.omega.test/"),
        signingSecret: SECRET,
        fetch: jsonFetch(duplicate),
        now: () => NOW_MS
      })
    ).resolves.toEqual(duplicate);

    for (const malformed of [
      { ...receipt(), extra: true },
      { ...receipt(), approvalId: "another-approval" },
      { ...receipt(), status: "duplicate", duplicate: true },
      { ...receipt(), request_id: "not-a-request-id" }
    ]) {
      await expect(
        sendWorkspaceApprovalDecisionCallback(INPUT, {
          baseUrl: "https://api.omega.test",
          signingSecret: SECRET,
          fetch: jsonFetch(malformed),
          now: () => NOW_MS
        })
      ).rejects.toMatchObject({ code: "invalid_receipt" });
    }
  });

  it("performs one physical attempt on HTTP failure", async () => {
    const fetchStub = jsonFetch(
      {
        schemaVersion: "omega-approval-callback/v1",
        error: { code: "callback_unavailable", message: "Callbacks are unavailable." }
      },
      503
    ) as ReturnType<typeof vi.fn> & typeof fetch;

    await expect(
      sendWorkspaceApprovalDecisionCallback(INPUT, {
        baseUrl: "https://api.omega.test",
        signingSecret: SECRET,
        fetch: fetchStub,
        now: () => NOW_MS
      })
    ).rejects.toMatchObject({ code: "http_error", status: 503 });
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("redacts the signing secret from transport and remote error messages", async () => {
    const throwingFetch = vi.fn(async () => {
      throw new Error(`socket failed while handling ${SECRET}`);
    }) as unknown as typeof fetch;
    let transportError: unknown;
    try {
      await sendWorkspaceApprovalDecisionCallback(INPUT, {
        baseUrl: "https://api.omega.test",
        signingSecret: SECRET,
        fetch: throwingFetch,
        now: () => NOW_MS
      });
    } catch (error) {
      transportError = error;
    }
    expect(throwingFetch).toHaveBeenCalledTimes(1);
    expect(transportError).toBeInstanceOf(OmegaWorkspaceApprovalCallbackError);
    expect(transportError).toMatchObject({ code: "transport_error" });
    expect(String(transportError)).toContain("[REDACTED]");
    expect(String(transportError)).not.toContain(SECRET);

    const echoingFetch = jsonFetch(
      {
        schemaVersion: "omega-approval-callback/v1",
        error: { code: "internal", message: `remote accidentally echoed ${SECRET}` }
      },
      500
    );
    await expect(
      sendWorkspaceApprovalDecisionCallback(INPUT, {
        baseUrl: "https://api.omega.test",
        signingSecret: SECRET,
        fetch: echoingFetch,
        now: () => NOW_MS
      })
    ).rejects.not.toThrow(SECRET);
  });

  it("rejects non-canonical inputs and bounded text before transport", async () => {
    const fetchStub = vi.fn() as unknown as typeof fetch;
    expect(() => workspaceApprovalCallbackPath(" padded ")).toThrow("canonical non-empty text");
    expect(OMEGA_WORKSPACE_APPROVAL_CALLBACK_MAX_BODY_BYTES).toBe(65_536);
    await expect(
      sendWorkspaceApprovalDecisionCallback(
        { ...INPUT, scope: { kind: "tenant", accountId: "account-1", unexpected: "field" } } as OmegaWorkspaceApprovalDecisionCallbackInput,
        { baseUrl: "https://api.omega.test", signingSecret: SECRET, fetch: fetchStub, now: () => NOW_MS }
      )
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe("approval lifecycle webhook types", () => {
  it("discriminates requested and resolved payloads through both event and envelope types", () => {
    expectTypeOf<OmegaWorkspaceApprovalRequestedWebhookEnvelope["event"]["payload"]["eventType"]>().toEqualTypeOf<
      "approval.requested"
    >();
    expectTypeOf<OmegaWorkspaceApprovalRequestedWebhookEnvelope["event"]["payload"]["approval"]>().toEqualTypeOf<
      OmegaWorkspaceApprovalRequested
    >();
    expectTypeOf<OmegaWorkspaceApprovalResolvedWebhookEnvelope["event"]["payload"]["eventType"]>().toEqualTypeOf<
      "approval.resolved"
    >();
    expectTypeOf<OmegaWorkspaceApprovalResolvedWebhookEnvelope["event"]["payload"]["approval"]>().toMatchTypeOf<
      OmegaWorkspaceApprovalResolved
    >();
    expectTypeOf<OmegaApprovalRequestedWebhookEnvelope>().toEqualTypeOf<
      OmegaWorkspaceApprovalRequestedWebhookEnvelope
    >();
  });
});
