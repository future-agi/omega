// An in-memory site for the crawl option examples: a MemoryCrawlFetch that serves fixed pages and
// records every URL it was asked for. No network.
import type { MemoryCrawlFetch } from "@omega/memory";

const page = (title: string, body: string, links: string[] = []) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>` +
  `<p>${body}</p>${links.map((href) => `<a href="${href}">${href}</a>`).join("")}` +
  "</main></body></html>";

export const PAGES: Record<string, string> = {
  "https://docs.acme.test/": page("Docs home", "Start here for Acme product documentation.", [
    "/billing",
    "/shipping",
    "/private/roadmap",
    "https://blog.acme.test/launch",
    "/billing?utm_source=newsletter"
  ]),
  "https://docs.acme.test/billing": page("Billing", "Invoices are issued on the first day.", [
    "/billing/refunds"
  ]),
  "https://docs.acme.test/billing/refunds": page("Refunds", "Refunds are paid within 14 days."),
  "https://docs.acme.test/shipping": page("Shipping", "Orders ship from Porto within two days."),
  "https://docs.acme.test/private/roadmap": page("Roadmap", "Next year we open a Lyon office."),
  "https://blog.acme.test/launch": page("Launch", "The blog announces a new product line.")
};

export const ROBOTS = "User-agent: *\nDisallow: /private/\n\nUser-agent: acme-indexer\nDisallow:\n";

/** A fetch over PAGES and ROBOTS. `requested` lists every URL fetched, in order. */
export function siteFetch(requested: string[] = []): MemoryCrawlFetch {
  return async (url) => {
    requested.push(url);
    if (url.endsWith("/robots.txt")) {
      return { url, status: 200, contentType: "text/plain", body: ROBOTS };
    }
    const body = PAGES[url];
    return body === undefined
      ? { url, status: 404, body: "" }
      : { url, status: 200, contentType: "text/html", body };
  };
}
