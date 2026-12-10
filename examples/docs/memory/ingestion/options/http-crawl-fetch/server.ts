// A loopback server for the transport example: /echo returns the request headers it received,
// /long returns a long page, and /slow answers after one second. No network.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    if (request.url === "/echo") {
      response.end(`${request.headers["user-agent"]} ${request.headers.authorization}`);
    } else if (request.url === "/long") {
      response.end(`<html><body>${"x".repeat(500)}</body></html>`);
    } else {
      const timer = setTimeout(() => response.end("late"), 1_000);
      response.on("close", () => clearTimeout(timer));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
