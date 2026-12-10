// A small website on loopback for the crawl in index-a-website-or-database.ts: it serves
// fixtures/site (robots.txt, three pages, an internal page and a PDF). No network is used.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const TYPES: Record<string, string> = {
  html: "text/html",
  txt: "text/plain",
  pdf: "application/pdf"
};

export async function startSite(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (request, response) => {
    const path = request.url === "/" ? "/index.html" : (request.url ?? "/");
    try {
      const body = await readFile(new URL(`./fixtures/site${path}`, import.meta.url));
      const type = TYPES[path.split(".").pop() ?? ""] ?? "text/plain";
      response.writeHead(200, { "content-type": type });
      response.end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}
