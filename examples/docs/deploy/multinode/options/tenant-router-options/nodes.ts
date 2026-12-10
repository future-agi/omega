// Test plumbing for the router examples: two stand-in nodes on loopback. node-a owns every tenant;
// node-b refuses with the 409 a reference node sends, naming node-a. Not shown on the page.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface StandIn {
  readonly url: string;
  readonly hits: string[];
  close(): Promise<void>;
}

function listen(server: Server, hits: string[]): Promise<StandIn> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        hits,
        close: () => new Promise((done) => server.close(() => done()))
      });
    });
  });
}

/** A node that answers with a fixed status and body, and records each path it was asked for. */
export function standIn(status: number, body: Record<string, unknown>): Promise<StandIn> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  return listen(server, hits);
}

/** A node that never answers, to exercise the router's upstream timeout. */
export function silentNode(): Promise<StandIn> {
  const hits: string[] = [];
  const server = createServer((req) => {
    hits.push(`${req.method} ${req.url}`);
  });
  return listen(server, hits).then((node) => ({
    ...node,
    close: () => {
      server.closeAllConnections();
      return node.close();
    }
  }));
}
