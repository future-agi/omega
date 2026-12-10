// httpCrawlFetch(init): the crawl transport over the platform fetch. `userAgent` and `headers` are
// sent with every request, `maxBytes` truncates each body, and `timeoutMs` aborts a slow response.
import { httpCrawlFetch } from "@omega/memory";

export async function main(site: string) {
  const fetchPage = httpCrawlFetch({
    userAgent: "acme-indexer/1.0", // (1)
    headers: { authorization: "Bearer <token>" }, // (2)
    maxBytes: 40, // (3)
    timeoutMs: 100 // (4)
  });
  const echoed = await fetchPage(`${site}echo`);
  const long = await fetchPage(`${site}long`);
  let slow = "";
  try {
    await fetchPage(`${site}slow`);
  } catch (error) {
    slow = (error as Error).name;
  }
  return { echoed: echoed.body, longLength: long.body.length, slow };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? "http://localhost/");
