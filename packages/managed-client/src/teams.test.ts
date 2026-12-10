import { describe, expect, it, vi } from "vitest";
import { OmegaClient, OMEGA_CLIENT_SURFACE, resolveOmegaClientRoute } from "./client.js";
import * as managed from "./index.js";

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function stubFetch(status = 200, body: unknown = { record: {}, reply: {} }): { readonly fn: typeof fetch; readonly calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const RECORD = {
  schema: "omega.run-control/v1",
  scope: "thread",
  target: "conv_seat_planner",
  action: "stop_reply",
  actor: { kind: "user", display: "Nikhil" },
  reason: "wrong file",
  at: "2026-11-30T12:00:00.000Z",
  result: { status: "applied", affected: ["task_turn_1"] }
};

const REPLY = {
  id: "msg_reply_1",
  pending: false,
  text: "This run stopped before it answered.",
  stopped: { by: "Nikhil", reason: "wrong file", at: "2026-11-30T12:00:00.000Z" }
};

function header(call: FetchCall, name: string): string | undefined {
  return (call.init.headers as Record<string, string>)[name];
}

describe("teams.stopReply: stop one agent's reply in a team room", () => {
  it("is on the client surface as the room route that stops one reply", () => {
    expect(Object.keys(OMEGA_CLIENT_SURFACE)).toContain("teams");
    expect(Object.keys((OMEGA_CLIENT_SURFACE as Record<string, Record<string, unknown>>).teams ?? {})).toEqual(["stopReply"]);
    expect(resolveOmegaClientRoute("teams", "stopReply")).toEqual({
      method: "POST",
      path: "/workspace/agent-teams/:teamId/messages/:messageId/stop"
    });
  });

  it("sends the route, the reason body and the caller's Idempotency-Key header, and answers { record, reply }", async () => {
    const { fn, calls } = stubFetch(200, { record: RECORD, reply: REPLY });
    const omega = new OmegaClient({ apiKey: "key", baseUrl: "https://api.omega.test", fetch: fn });
    const teams = (omega as unknown as { teams: { stopReply: (...args: unknown[]) => Promise<unknown> } }).teams;

    const answer = await teams.stopReply("team/alpha", "msg 1", { reason: "wrong file", idempotencyKey: "stop-key-1" });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.omega.test/workspace/agent-teams/team%2Falpha/messages/msg%201/stop");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ reason: "wrong file" });
    expect(header(calls[0]!, "authorization")).toBe("Bearer key");
    expect(header(calls[0]!, "idempotency-key")).toBe("stop-key-1");
    expect(answer).toEqual({ record: RECORD, reply: REPLY });
  });

  it("sends an empty body without a reason and still keys the request for a safe retry", async () => {
    const { fn, calls } = stubFetch(200, { record: { ...RECORD, reason: undefined }, reply: REPLY });
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    const teams = (omega as unknown as { teams: { stopReply: (...args: unknown[]) => Promise<unknown> } }).teams;

    await teams.stopReply("team_a", "msg_b");

    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({});
    expect(header(calls[0]!, "idempotency-key")).toMatch(/\S/);
  });

  it("reads each refusal the route answers as a typed refusal with the server's sentence", async () => {
    const read = (managed as Record<string, unknown>).readTeamStopReplyRefusal as ((error: unknown) => unknown) | undefined;
    expect(typeof read).toBe("function");
    const cases = [
      {
        status: 403,
        body: {
          error: {
            code: "RUNCTL_FORBIDDEN",
            message: "You can't stop this reply.",
            details: { refusal: { kind: "policy", code: "RUNCTL_FORBIDDEN", message: "You can't stop this reply. Ask the person who posted or a team admin." } }
          }
        },
        expected: { status: 403, code: "RUNCTL_FORBIDDEN", message: "You can't stop this reply. Ask the person who posted or a team admin." }
      },
      {
        status: 409,
        body: { code: "already_settled", message: "This reply already finished." },
        expected: { status: 409, code: "already_settled", message: "This reply already finished." }
      },
      {
        status: 409,
        body: { error: { code: "not_stoppable", message: "This reply started before replies could be stopped." } },
        expected: { status: 409, code: "not_stoppable", message: "This reply started before replies could be stopped." }
      },
      {
        status: 400,
        body: { error: "RUNCTL_REASON_INVALID", message: "A reason is at most 280 characters." },
        expected: { status: 400, code: "RUNCTL_REASON_INVALID", message: "A reason is at most 280 characters." }
      },
      {
        status: 404,
        body: { error: { code: "reply_not_found", message: "No such reply in this team's room." } },
        expected: { status: 404, code: "reply_not_found", message: "No such reply in this team's room." }
      }
    ];
    for (const { status, body, expected } of cases) {
      const { fn } = stubFetch(status, body);
      const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn, maxRetries: 0 });
      const teams = (omega as unknown as { teams: { stopReply: (...args: unknown[]) => Promise<unknown> } }).teams;
      const error = await teams.stopReply("team_a", "msg_b").then(
        () => undefined,
        (caught: unknown) => caught
      );
      expect(error).toMatchObject({ name: "OmegaApiError", status });
      expect(read?.(error)).toMatchObject(expected);
    }
    expect(read?.(new Error("socket hang up"))).toBeUndefined();
  });
});
