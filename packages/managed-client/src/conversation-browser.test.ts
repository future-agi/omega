import { describe, expect, expectTypeOf, it } from "vitest";

import {
  OmegaRunsResource,
  resolveOmegaClientRoute,
  type OmegaApiPromise,
  type OmegaConversationBrowserStreamTokenRequest,
  type OmegaRequestInit,
  type OmegaTransport
} from "./client.js";
import type { OmegaConversationBrowserStreamTokenRequest as PublicStreamTokenRequest } from "./index.js";
import type {
  OmegaBrowserActionsResponse,
  OmegaBrowserCaptureResponse,
  OmegaBrowserSessionResponse,
  OmegaBrowserStreamTokenResponse
} from "./runtime-admin.js";

function recordingTransport(): { readonly transport: OmegaTransport; readonly calls: OmegaRequestInit[] } {
  const calls: OmegaRequestInit[] = [];
  return {
    calls,
    transport: {
      request<T = unknown>(init: OmegaRequestInit): OmegaApiPromise<T> {
        calls.push(init);
        return Promise.resolve({}) as unknown as OmegaApiPromise<T>;
      },
      requestRaw(): Promise<Response> {
        return Promise.resolve(new Response());
      }
    }
  };
}

describe("conversation browser SDK", () => {
  it("locks the four browser aliases onto the existing runs resource", () => {
    expect(resolveOmegaClientRoute("runs", "browserSession")).toEqual({
      method: "GET",
      path: "/workspace/conversations/:conversationId/browser/session"
    });
    expect(resolveOmegaClientRoute("runs", "browserActions")).toEqual({
      method: "GET",
      path: "/workspace/conversations/:conversationId/browser/actions"
    });
    expect(resolveOmegaClientRoute("runs", "browserCapture")).toEqual({
      method: "GET",
      path: "/workspace/conversations/:conversationId/browser/captures/:sha"
    });
    expect(resolveOmegaClientRoute("runs", "mintBrowserStreamToken")).toEqual({
      method: "POST",
      path: "/workspace/conversations/:conversationId/browser/stream-token"
    });
  });

  it("addresses browser data by conversation and strips privileged selectors from wider inputs", async () => {
    const { transport, calls } = recordingTransport();
    const runs = new OmegaRunsResource(transport);
    const signal = new AbortController().signal;

    await runs.browserSession("conversation/one", { timeout: 1_000 });
    await runs.browserActions(
      "conversation/one",
      { since: 4, limit: 20, taskId: "managed-task" } as { since: number; limit: number; taskId: string },
      { signal }
    );
    await runs.browserCapture("conversation/one", "sha/one", { maxRetries: 0 });
    await runs.mintBrowserStreamToken(
      "conversation/one",
      {
        kind: "vnc",
        refresh: true,
        principal: "operator:attacker",
        accountId: "account-attacker",
        taskId: "managed-task"
      } as OmegaConversationBrowserStreamTokenRequest,
      { idempotencyKey: "mint-conversation-browser" }
    );

    expect(calls).toEqual([
      {
        method: "GET",
        path: "/workspace/conversations/conversation%2Fone/browser/session",
        timeout: 1_000
      },
      {
        method: "GET",
        path: "/workspace/conversations/conversation%2Fone/browser/actions",
        query: { since: 4, limit: 20 },
        signal
      },
      {
        method: "GET",
        path: "/workspace/conversations/conversation%2Fone/browser/captures/sha%2Fone",
        maxRetries: 0
      },
      {
        method: "POST",
        path: "/workspace/conversations/conversation%2Fone/browser/stream-token",
        body: { kind: "vnc", refresh: true },
        idempotencyKey: "mint-conversation-browser"
      }
    ]);
  });

  it("reuses browser response contracts and exposes only kind and refresh for token minting", () => {
    const { transport } = recordingTransport();
    const runs = new OmegaRunsResource(transport);

    expectTypeOf(runs.browserSession("conversation")).toEqualTypeOf<OmegaApiPromise<OmegaBrowserSessionResponse>>();
    expectTypeOf(runs.browserActions("conversation")).toEqualTypeOf<OmegaApiPromise<OmegaBrowserActionsResponse>>();
    expectTypeOf(runs.browserCapture("conversation", "sha")).toEqualTypeOf<OmegaApiPromise<OmegaBrowserCaptureResponse>>();
    expectTypeOf(runs.mintBrowserStreamToken("conversation")).toEqualTypeOf<
      OmegaApiPromise<OmegaBrowserStreamTokenResponse>
    >();
    expectTypeOf<keyof OmegaConversationBrowserStreamTokenRequest>().toEqualTypeOf<"kind" | "refresh">();
    expectTypeOf<PublicStreamTokenRequest>().toEqualTypeOf<OmegaConversationBrowserStreamTokenRequest>();
  });
});
