// API starters under omega serve keep where the request came from (chat, edit, retry, graph) and omit via on plain run routes.
import type { IncomingMessage } from "node:http";
import { STUDIO_STARTED_IN_HEADER } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { studioRunStarter } from "./run-starter.js";

type StarterContext = Pick<StudioRouteContext, "req" | "state" | "url" | "tokenAccepted">;

function serveContext(pathname: string, headers: Readonly<Record<string, string>> = {}): StarterContext {
  const normalized: Record<string, string> = {};
  const rawHeaders: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    normalized[name.toLowerCase()] = value;
    rawHeaders.push(name, value);
  }
  const req = { headers: normalized, rawHeaders } as unknown as IncomingMessage;
  const state = {
    identity: { mode: "serve", deployment: null },
    devStore: {}
  } as unknown as StudioServerState;
  return { req, state, url: new URL(`http://127.0.0.1${pathname}`), tokenAccepted: true };
}

describe("studioRunStarter with serve API callers", () => {
  it("stamps via chat for a deployment token on the chat messages route", () => {
    const stamp = studioRunStarter(
      serveContext("/studio/v1/threads/thread_1/chat/messages", { "x-omega-actor": "token" }),
      {},
      false
    );
    expect(stamp).toEqual({ kind: "api", name: "Deployment token", via: "chat" });
  });

  it("stamps via edit, retry and graph for a deployment token on Studio routes", () => {
    expect(studioRunStarter(
      serveContext("/studio/v1/threads/thread_1/chat/turns/turn_1/edit", { "x-omega-actor": "token" }),
      {},
      false
    )).toEqual({ kind: "api", name: "Deployment token", via: "edit" });

    expect(studioRunStarter(
      serveContext("/studio/v1/threads/thread_1/chat/replies/run_1/retry", { "x-omega-actor": "token" }),
      {},
      false
    )).toEqual({ kind: "api", name: "Deployment token", via: "retry" });

    expect(studioRunStarter(
      serveContext("/studio/v1/threads/thread_1/runs", { "x-omega-actor": "token", [STUDIO_STARTED_IN_HEADER]: "graph" }),
      {},
      false
    )).toEqual({ kind: "api", name: "Deployment token", via: "graph" });
  });

  it("omits via for a deployment token on a plain run route", () => {
    const stamp = studioRunStarter(
      serveContext("/studio/v1/runs", { "x-omega-actor": "token" }),
      {},
      false
    );
    expect(stamp).toEqual({ kind: "api", name: "Deployment token" });
    expect(Object.hasOwn(stamp!, "via")).toBe(false);
  });

  it("keeps caller userId and metadata alongside via on chat messages", () => {
    const stamp = studioRunStarter(
      serveContext("/studio/v1/threads/thread_1/chat/messages", { "x-omega-actor": "token" }),
      { userId: "api-client-7", metadata: { source: "billing-sync" } },
      false
    );
    expect(stamp).toEqual({ kind: "api", name: "Deployment token", via: "chat", userId: "api-client-7", hasMetadata: true });
  });

  it("keeps a signed-in user on chat messages as a person starter", () => {
    const stamp = studioRunStarter(
      serveContext("/studio/v1/threads/thread_1/chat/messages", { "x-omega-actor": "user:ada" }),
      {},
      false
    );
    expect(stamp).toEqual({ kind: "person", name: "ada", via: "chat" });
  });
});
