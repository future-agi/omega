import { describe, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { createTransportRetryHud } from "./transport-retry-hud.js";

function request(agentId: string): ModelRequest {
  return { agent: { id: agentId, model: "fixture" } as ModelRequest["agent"], messages: [], tools: [], modalities: ["text"] };
}

function harness(initialLabel: string | undefined) {
  let label = initialLabel;
  const painted: string[] = [];
  const hud = createTransportRetryHud({
    isForeground: (req) => req.agent.id === "omega-chat",
    currentLabel: () => label,
    show: (next) => { label = next; painted.push(next); },
    maxRetries: () => 3,
  });
  return {
    hud,
    painted,
    repaint: (next: string) => { label = next; },
    label: () => label,
  };
}

const rateLimited = Object.assign(new Error("429 Too Many Requests"), { status: 429 });
const lost = Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });

describe("transport retry HUD", () => {
  it("names a backoff as a RECONNECT, never as a whole-turn retry", () => {
    const h = harness("thinking");
    h.hud.onRetry({ attempt: 1, delayMs: 500, error: lost, request: request("omega-chat") });
    expect(h.painted).toEqual(["↻ reconnecting 1/3 — network error, waiting 0.5s"]);
    expect(h.painted.some((label) => label.startsWith("↻ retrying"))).toBe(false);
  });

  it("says what a limit or an overload of the provider is, with the wait and without a count", () => {
    const h = harness("thinking");
    h.hud.onRetry({ attempt: 7, delayMs: 11_400, error: rateLimited, request: request("omega-chat") });
    h.hud.onRetry({ attempt: 8, delayMs: 20_000, error: Object.assign(new Error("Overloaded"), { status: 529 }), request: request("omega-chat") });
    expect(h.painted).toEqual(["↻ The provider asks for a pause; trying again in 11.4s", "↻ The provider is overloaded; trying again in 20s"]);
  });

  it("puts the previous label back once the backoff ends, so the answer never streams under a stale line", () => {
    const h = harness("reading the code");
    const req = request("omega-chat");
    h.hud.onRetry({ attempt: 1, delayMs: 500, error: lost, request: req });
    h.hud.onRetryResume({ attempt: 1, request: req });
    expect(h.label()).toBe("reading the code");
    expect(h.painted).toEqual(["↻ reconnecting 1/3 — network error, waiting 0.5s", "reading the code"]);
  });

  it("leaves a newer label alone: something that repainted during the backoff is the truth", () => {
    const h = harness("thinking");
    const req = request("omega-chat");
    h.hud.onRetry({ attempt: 1, delayMs: 500, error: rateLimited, request: req });
    h.repaint("interrupted");
    h.hud.onRetryResume({ attempt: 1, request: req });
    expect(h.label()).toBe("interrupted");
  });

  it("never lets another consumer of the shared provider (a lane, the verifier) touch the foreground HUD", () => {
    const h = harness("thinking");
    const lane = request("chat-sub-researcher");
    h.hud.onRetry({ attempt: 1, delayMs: 500, error: rateLimited, request: lane });
    h.hud.onRetryResume({ attempt: 1, request: lane });
    expect(h.painted).toEqual([]);
    expect(h.label()).toBe("thinking");
  });

  it("restores to the label from before the FIRST backoff when two backoffs run back to back", () => {
    const h = harness("thinking");
    const req = request("omega-chat");
    h.hud.onRetry({ attempt: 1, delayMs: 500, error: rateLimited, request: req });
    h.hud.onRetryResume({ attempt: 1, request: req });
    h.hud.onRetry({ attempt: 2, delayMs: 1000, error: rateLimited, request: req });
    h.hud.onRetryResume({ attempt: 2, request: req });
    expect(h.label()).toBe("thinking");
    expect(h.painted).toContain("↻ The provider asks for a pause; trying again in 1s");
  });

  it("falls back to a plain working label when nothing was labelled before the backoff", () => {
    const h = harness(undefined);
    const req = request("omega-chat");
    h.hud.onRetry({ attempt: 1, delayMs: 0, error: rateLimited, request: req });
    h.hud.onRetryResume({ attempt: 1, request: req });
    expect(h.label()).toBe("thinking");
  });
});
