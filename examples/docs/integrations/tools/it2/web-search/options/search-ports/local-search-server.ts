// A stand-in search server on loopback for the port-options example: it answers the SearXNG,
// Perplexity and DuckDuckGo paths the example points its ports at, stalls on /slow, answers 429 on
// /busy, and records each request it receives. Tests start it; the page's example only receives its base URL.
import http from "node:http";
import { RESPONSES } from "../../search-backends.ts";

export interface ReceivedRequest {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

export interface LocalSearchServer {
  readonly base: string;
  readonly received: ReceivedRequest[];
  close(): Promise<void>;
}

const PERPLEXITY_CITATIONS = {
  choices: [{ message: { content: "Node.js 18 added node:test; it is stable since Node.js 20." } }],
  citations: ["https://nodejs.org/api/test.html"]
};

const DDG_INSTANT_ANSWER = {
  Heading: "Node.js",
  AbstractText: "Node.js is a cross-platform JavaScript runtime environment.",
  AbstractURL: "https://en.wikipedia.org/wiki/Node.js",
  Results: [],
  RelatedTopics: []
};

function answer(path: string): { status: number; type: string; text: string } | "stall" {
  if (path.startsWith("/search")) return { status: 200, type: "application/json", text: JSON.stringify(RESPONSES["searx.example.org"]) };
  if (path.startsWith("/perplexity")) return { status: 200, type: "application/json", text: JSON.stringify(PERPLEXITY_CITATIONS) };
  if (path.startsWith("/ddg-html")) return { status: 200, type: "text/html", text: String(RESPONSES["html.duckduckgo.com"]) };
  if (path.startsWith("/ddg")) return { status: 200, type: "application/json", text: JSON.stringify(DDG_INSTANT_ANSWER) };
  if (path.startsWith("/slow")) return "stall";
  if (path.startsWith("/busy")) return { status: 429, type: "application/json", text: '{"error":"rate limited"}' };
  return { status: 404, type: "text/plain", text: "not found" };
}

export async function startLocalSearchServer(): Promise<LocalSearchServer> {
  const received: ReceivedRequest[] = [];
  const stalled = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const path = req.url ?? "/";
      received.push({ method: req.method ?? "GET", path, body });
      const reply = answer(path);
      if (reply === "stall") {
        stalled.add(res);
        return;
      }
      res.writeHead(reply.status, { "content-type": reply.type });
      res.end(reply.text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  return {
    base: `http://127.0.0.1:${port}`,
    received,
    close: async () => {
      for (const res of stalled) res.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
