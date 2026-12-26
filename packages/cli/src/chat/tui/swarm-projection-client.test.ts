import { afterEach, describe, expect, it, vi } from "vitest";
import { createSwarmFabricHttpClient } from "./swarm-projection-client.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the live client of the swarm board", () => {
  const answer = () => vi.fn(async () => new Response("[]", { status: 200 }));

  it("sends nothing off this machine in local-only mode, neither a list nor the stream", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const send = answer();
    vi.stubGlobal("fetch", send);
    const client = createSwarmFabricHttpClient({
      baseUrl: "https://fabric.example.com",
      bearerToken: "made-up",
    });
    await expect(client.listNodes()).rejects.toThrow(/local-only/iu);
    await expect(client.subscribeStream("one", () => undefined)).rejects.toThrow(/local-only/iu);
    expect(send).not.toHaveBeenCalled();
    await createSwarmFabricHttpClient({ baseUrl: "http://127.0.0.1:4100" }).listNodes();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not let an id lead to another path", async () => {
    const send = answer();
    const client = createSwarmFabricHttpClient({
      baseUrl: "http://127.0.0.1:4100",
      fetchImpl: send as unknown as typeof fetch,
    });
    await expect(client.scaleSwarm("..", 5)).rejects.toThrow(/id in a request path/u);
    await expect(client.subscribeStream("..", () => undefined)).rejects.toThrow(
      /id in a request path/u,
    );
    expect(send).not.toHaveBeenCalled();
    await client.scaleSwarm("a/b", 5);
    expect(String(send.mock.calls[0]?.at(0))).toContain("/swarms/a%2Fb/scale");
  });
});
