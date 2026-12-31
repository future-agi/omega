import { describe, expect, it, vi } from "vitest";
import { createSwarmHubControl, swarmControlPath } from "./swarm-control-client.js";

describe("swarm hub control client", () => {
  it("maps member, squad and swarm controls to their mounted routes", () => {
    expect(
      swarmControlPath("run", { scope: "member", action: "pause", memberId: "member/one" }),
    ).toBe("/swarm/v1/swarms/run/members/member%2Fone/pause");
    expect(swarmControlPath("run", { scope: "squad", action: "resume", squadId: "red" })).toBe(
      "/swarm/v1/swarms/run/squads/red/resume",
    );
    expect(swarmControlPath("run", { scope: "swarm", action: "hold" })).toBe(
      "/swarm/v1/swarms/run/hold",
    );
  });

  it("sends a control with a chosen key once and returns the structured receipt", async () => {
    const sent: Request[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      sent.push(request);
      if (request.method === "GET")
        return new Response(JSON.stringify({ receipts: [] }), { status: 200 });
      return new Response(
        JSON.stringify({
          status: "queued",
          receipt: {
            id: "receipt-1",
            seq: 1,
            swarmId: "run",
            action: "steer",
            scope: "member",
            status: "queued",
            members: ["run/node/member"],
            hash: "sha256:abc",
            previousHash: null,
          },
          events: [{ kind: "agent.control" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const client = createSwarmHubControl({
      serverUrl: "https://hub.example",
      swarmId: "run",
      token: "serve-token",
      fetchImpl,
    });
    const request = {
      scope: "member" as const,
      action: "steer" as const,
      memberId: "member",
      note: "inspect",
      idempotencyKey: "steer-1",
    };
    const first = await client.controlWithReceipt(request);
    const second = await client.controlWithReceipt(request);
    expect(first.receipt?.id).toBe("receipt-1");
    expect(first.events).toEqual([{ kind: "agent.control" }]);
    expect(sent[1]!.url).toBe("https://hub.example/swarm/v1/swarms/run/members/member/steer");
    expect(sent[1]!.headers.get("authorization")).toBe("Bearer serve-token");
    expect(sent[1]!.headers.get("idempotency-key")).toBe("steer-1");
    expect(sent.map((request) => request.method)).toEqual(["GET", "POST"]);
    expect(JSON.parse(await sent[1]!.text())).toEqual({ note: "inspect" });
    expect(second.status).toBe("queued");
  });

  it("sends the same control again when its caller asks for it again, whatever older receipts say", async () => {
    const receipts = [
      { id: "receipt-1", seq: 1, action: "hold", scope: "swarm", status: "delivered", members: [] },
    ];
    const actions: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      if (init?.method === "GET")
        return new Response(JSON.stringify({ receipts }), { status: 200 });
      actions.push(new URL(String(input)).pathname.split("/").at(-1)!);
      return new Response(JSON.stringify({ status: "delivered" }), { status: 200 });
    });
    const client = createSwarmHubControl({
      serverUrl: "https://hub.example",
      swarmId: "run",
      token: "serve-token",
      fetchImpl,
    });
    await client.hold();
    await client.release();
    await client.hold();
    expect(actions).toEqual(["hold", "release", "hold"]);
  });

  it("sends controls in the order they were made, and one with a chosen key once while it is under way", async () => {
    const posted: string[] = [];
    let reads = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      if (init?.method === "GET") {
        reads += 1;
        await new Promise((resolve) => setTimeout(resolve, reads === 1 ? 40 : 0));
        return new Response(JSON.stringify({ receipts: [] }), { status: 200 });
      }
      posted.push(new URL(String(input)).pathname.split("/").at(-1)!);
      return new Response(JSON.stringify({ status: "delivered" }), { status: 200 });
    });
    const client = createSwarmHubControl({
      serverUrl: "https://hub.example",
      swarmId: "run",
      token: "serve-token",
      fetchImpl,
    });
    const pause = { scope: "member", action: "pause", memberId: "m", idempotencyKey: "k" } as const;
    await Promise.all([
      client.hold(),
      client.release(),
      client.controlWithReceipt(pause),
      client.controlWithReceipt(pause),
    ]);
    expect(posted).toEqual(["hold", "release", "pause"]);
  });

  it("does not take an older receipt for a control that was lost", async () => {
    const older = {
      id: "receipt-1",
      seq: 1,
      action: "stop",
      scope: "swarm",
      status: "delivered",
      members: [],
    };
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === "POST") throw new TypeError("connection reset");
      return new Response(JSON.stringify({ receipts: [older] }), { status: 200 });
    });
    const client = createSwarmHubControl({
      serverUrl: "https://hub.example",
      swarmId: "run",
      token: "serve-token",
      fetchImpl,
    });
    await expect(client.stopSwarm()).rejects.toThrow("connection reset");
  });

  it("verifies a durable receipt when the control response is lost", async () => {
    const sent: Request[] = [];
    let reads = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      sent.push(request);
      if (request.method === "POST") throw new TypeError("connection reset");
      reads += 1;
      if (reads === 1) return new Response(JSON.stringify({ receipts: [] }), { status: 200 });
      return new Response(
        JSON.stringify({
          receipts: [
            {
              id: "receipt-2",
              seq: 2,
              swarmId: "run",
              action: "pause",
              actor: "operator",
              scope: "member",
              targetId: "member",
              status: "delivered",
              members: ["run/node/member"],
              hash: "sha256:def",
              previousHash: null,
            },
          ],
        }),
        { status: 200 },
      );
    });
    const client = createSwarmHubControl({
      serverUrl: "https://hub.example",
      swarmId: "run",
      token: "serve-token",
      fetchImpl,
    });
    const result = await client.controlWithReceipt({
      scope: "member",
      action: "pause",
      memberId: "member",
    });
    expect(result.receipt?.id).toBe("receipt-2");
    expect(sent.map((request) => request.method)).toEqual(["GET", "POST", "GET"]);
  });

  it("lets a caller provide the replay key and surfaces hub failures", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      expect(new Headers(init?.headers).get("idempotency-key")).toBe("control-42");
      return new Response(JSON.stringify({ error: { code: "steer_unsupported" } }), {
        status: 409,
      });
    });
    const client = createSwarmHubControl({
      serverUrl: "https://hub.example",
      swarmId: "run",
      token: "serve-token",
      fetchImpl,
    });
    await expect(
      client.controlWithReceipt({
        scope: "member",
        action: "steer",
        memberId: "member",
        note: "inspect",
        idempotencyKey: "control-42",
      }),
    ).rejects.toThrow("HTTP 409");
  });

  it("reads the receipts again when the connection of a restarted hub was dead, and gives up when that fails too", async () => {
    const lost = new TypeError("fetch failed");
    const fetchImpl = vi.fn<typeof fetch>();
    fetchImpl.mockRejectedValueOnce(lost);
    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({ receipts: [{ seq: 1 }] })));
    const control = createSwarmHubControl({
      serverUrl: "http://127.0.0.1:1",
      swarmId: "run",
      token: "operator",
      fetchImpl,
    });
    expect(await control.receipts()).toEqual([{ seq: 1 }]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    fetchImpl.mockReset();
    fetchImpl.mockRejectedValue(lost);
    await expect(control.receipts()).rejects.toBe(lost);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    fetchImpl.mockReset();
    fetchImpl.mockResolvedValue(new Response("", { status: 401 }));
    await expect(control.receipts()).rejects.toThrow("HTTP 401");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
