import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { httpCrawlFetch } from "./connector-crawl.js";

/**
 * W-059: `httpCrawlFetch({ maxBytes })` was documented as refusing a larger body. It truncates:
 * the page comes back with status 200 and its first `maxBytes` characters.
 */
describe("httpCrawlFetch maxBytes truncates, it does not refuse (W-059)", () => {
  let server: Server;
  let base = "";
  const page = `<html><body>${"a".repeat(500)}</body></html>`;

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(page);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("returns the first maxBytes characters of a longer page", async () => {
    const fetchPage = httpCrawlFetch({ maxBytes: 100 });
    const response = await fetchPage(`${base}/long`);
    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(100);
    expect(response.body).toBe(page.slice(0, 100));
  });

  it("returns a page at or under maxBytes unchanged", async () => {
    const fetchPage = httpCrawlFetch({ maxBytes: page.length });
    const response = await fetchPage(`${base}/exact`);
    expect(response.body).toBe(page);
  });
});
