import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
import { A2AHttpClient, A2AClientError, a2aAgentCardUrl, a2aLegacyAgentCardUrl } from "./index.js";

const card = {
  name: "Researcher",
  url: "https://agent.example/a2a",
  protocolVersion: "0.3.0",
  capabilities: {},
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"]
};

interface Seen {
  readonly url: string;
  readonly headers: Record<string, string>;
}

function recordingFetch(handler: (url: string) => Response): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
    return handler(String(input));
  };
  return { fetch: fetchImpl, seen };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing test server address");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

describe("a2aAgentCardUrl", () => {
  it("names the current well-known path, /.well-known/agent-card.json", () => {
    expect(a2aAgentCardUrl("https://agent.example/a2a?x=1#y")).toBe("https://agent.example/.well-known/agent-card.json");
    expect(a2aLegacyAgentCardUrl("https://agent.example/a2a")).toBe("https://agent.example/.well-known/agent.json");
  });
});

describe("A2AHttpClient.fetchAgentCard", () => {
  it("refuses cross-origin redirects before sending endpoint or card credentials to the target", async () => {
    const received: string[] = [];
    const target = createServer((request, response) => {
      received.push(String(request.headers["x-api-key"]));
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(card));
    });
    const targetUrl = await listen(target);
    const source = createServer((_request, response) => {
      response.writeHead(302, { location: `${targetUrl}/card` });
      response.end();
    });
    const sourceUrl = await listen(source);
    try {
      const client = new A2AHttpClient({
        endpointUrl: `${sourceUrl}/a2a`, agentCardUrl: `${sourceUrl}/card`,
        headers: { "X-Api-Key": "endpoint-test-token" },
        agentCardHeaders: { "X-Card-Key": "card-test-token" }
      });
      await expect(client.fetchAgentCard()).rejects.toThrow(/cross-origin redirect/i);
      expect(received).toEqual([]);
    } finally {
      await close(source);
      await close(target);
    }
  });

  it("follows same-origin relative redirects with the expected credentials", async () => {
    const seen: Array<{ path: string; key: string | undefined }> = [];
    const server = createServer((request, response) => {
      seen.push({ path: request.url!, key: request.headers["x-api-key"] as string | undefined });
      if (request.url === "/card") response.writeHead(307, { location: "/resolved-card" }).end();
      else response.setHeader("content-type", "application/json").end(JSON.stringify(card));
    });
    const origin = await listen(server);
    try {
      const client = new A2AHttpClient({ endpointUrl: `${origin}/a2a`, agentCardUrl: `${origin}/card`, headers: { "X-Api-Key": "test-token" } });
      expect((await client.fetchAgentCard()).card.name).toBe("Researcher");
      expect(seen).toEqual([{ path: "/card", key: "test-token" }, { path: "/resolved-card", key: "test-token" }]);
    } finally {
      await close(server);
    }
  });

  it("refuses a redirect whose target the runtime hides (a browser's opaque redirect)", async () => {
    const { fetch, seen } = recordingFetch(() => {
      const opaque = new Response(null, { status: 200 });
      Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
      Object.defineProperty(opaque, "status", { value: 0 });
      return opaque;
    });
    await expect(new A2AHttpClient({ agentCardUrl: "https://agent.example/card", fetch }).fetchAgentCard())
      .rejects.toThrow(/redirect whose target this runtime hides/);
    expect(seen).toHaveLength(1);
  });

  it("bounds same-origin redirect loops", async () => {
    const { fetch, seen } = recordingFetch(() => new Response(null, { status: 308, headers: { location: "/card" } }));
    await expect(new A2AHttpClient({ agentCardUrl: "https://agent.example/card", fetch }).fetchAgentCard())
      .rejects.toThrow(/too many.*redirect/i);
    expect(seen).toHaveLength(11);
  });

  it("falls back to the legacy /.well-known/agent.json when agent-card.json is not found", async () => {
    const { fetch, seen } = recordingFetch((url) =>
      url.endsWith("/.well-known/agent.json") ? json(card) : new Response("not found", { status: 404 })
    );
    const client = new A2AHttpClient({ agentCardUrl: a2aAgentCardUrl("https://agent.example"), fetch });
    const result = await client.fetchAgentCard();
    expect(result.card.name).toBe("Researcher");
    expect(seen.map((request) => request.url)).toEqual([
      "https://agent.example/.well-known/agent-card.json",
      "https://agent.example/.well-known/agent.json"
    ]);
  });

  it("does not fall back for a card URL the caller chose, or on errors other than 404", async () => {
    const custom = recordingFetch(() => new Response("not found", { status: 404 }));
    await expect(new A2AHttpClient({ agentCardUrl: "https://agent.example/cards/x.json", fetch: custom.fetch }).fetchAgentCard())
      .rejects.toBeInstanceOf(A2AClientError);
    expect(custom.seen).toHaveLength(1);

    const failing = recordingFetch(() => new Response("boom", { status: 500 }));
    await expect(new A2AHttpClient({ agentCardUrl: a2aAgentCardUrl("https://agent.example"), fetch: failing.fetch }).fetchAgentCard())
      .rejects.toThrow("HTTP 500");
    expect(failing.seen).toHaveLength(1);
  });

  it("does not send the configured headers to a card host other than the endpoint's", async () => {
    const { fetch, seen } = recordingFetch(() => json(card));
    const client = new A2AHttpClient({
      agentCardUrl: "https://registry.example/cards/researcher.json",
      endpointUrl: "https://agent.example/a2a",
      headers: { Authorization: "Bearer agent-token" },
      fetch
    });
    await client.fetchAgentCard({ headers: { "X-Api-Key": "request-secret" } });
    expect(seen[0]!.headers.Authorization).toBeUndefined();
    expect(seen[0]!.headers["X-Api-Key"]).toBeUndefined();
    expect(seen[0]!.headers.Accept).toBe("application/json");
  });

  it("does not send the configured headers to the card when no endpoint URL is configured", async () => {
    const { fetch, seen } = recordingFetch(() => json(card));
    await new A2AHttpClient({ agentCardUrl: "https://agent.example/.well-known/agent-card.json", headers: { Authorization: "Bearer t" }, fetch })
      .fetchAgentCard();
    expect(seen[0]!.headers.Authorization).toBeUndefined();
  });

  it("sends the configured headers when the card is on the endpoint's origin", async () => {
    const { fetch, seen } = recordingFetch(() => json(card));
    await new A2AHttpClient({
      agentCardUrl: "https://agent.example/.well-known/agent-card.json",
      endpointUrl: "https://agent.example/a2a",
      headers: { Authorization: "Bearer t" },
      fetch
    }).fetchAgentCard();
    expect(seen[0]!.headers.Authorization).toBe("Bearer t");
  });

  it("sends agentCardHeaders with the card fetch, wherever the card is", async () => {
    const { fetch, seen } = recordingFetch(() => json(card));
    await new A2AHttpClient({
      agentCardUrl: "https://registry.example/cards/researcher.json",
      agentCardHeaders: { Authorization: "Bearer registry-token" },
      headers: { Authorization: "Bearer agent-token" },
      fetch
    }).fetchAgentCard();
    expect(seen[0]!.headers.Authorization).toBe("Bearer registry-token");
  });
});
