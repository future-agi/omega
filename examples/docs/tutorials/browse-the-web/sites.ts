// The two practice sites of "Browse the web inside an allow-list", both on loopback: a lamp shop at
// http://127.0.0.1:<port>/, and another site at http://localhost:<port>/ that is never on the list.
// To the allow-list and to the browser, `localhost` and `127.0.0.1` are different hosts. Each site
// logs the requests it receives, so a checkpoint can show which site the browser really contacted.
import http from "node:http";

const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body>\n${body}\n</body></html>`;

/** Lamps as the shop lists them: name, price, units in stock, and when an order ships. */
export const LAMPS = [
  { slug: "reading-lamp", name: "Reading lamp", price: "35.00", stock: 0, ships: "in 3 weeks" },
  { slug: "desk-lamp", name: "Desk lamp", price: "42.00", stock: 3, ships: "within 2 days" },
  { slug: "floor-lamp", name: "Floor lamp", price: "89.00", stock: 5, ships: "within 2 days" }
] as const;

function shopPage(path: string): string | undefined {
  if (path === "/") {
    const rows = LAMPS.map((lamp) =>
      `<tr><td><a href="/lamps/${lamp.slug}">${lamp.name}</a></td><td>${lamp.price}</td><td>${lamp.stock}</td></tr>`);
    return page("Lamp shop", [
      "<h1>Lamp shop</h1>",
      "<table><thead><tr><th>Lamp</th><th>Price</th><th>In stock</th></tr></thead><tbody>",
      ...rows,
      "</tbody></table>",
      `<p><a href="/go/price-match">Price match</a> <a href="/contact">Contact us</a></p>`
    ].join("\n"));
  }
  const lamp = LAMPS.find((item) => path === `/lamps/${item.slug}`);
  if (lamp !== undefined) {
    return page(lamp.name, [
      `<h1>${lamp.name}</h1>`,
      `<p>Price: ${lamp.price}. In stock: ${lamp.stock}. Ships ${lamp.ships}.</p>`,
      `<a href="/">All lamps</a>`
    ].join("\n"));
  }
  if (path === "/contact") {
    return page("Contact us", [
      "<h1>Contact us</h1>",
      `<form method="post" action="/contact">`,
      `<label>Message <textarea name="message"></textarea></label>`,
      `<button type="submit">Send</button>`,
      "</form>"
    ].join("\n"));
  }
  return undefined;
}

function otherPage(path: string): string | undefined {
  if (path === "/") return page("Lamp deals", "<h1>Lamp deals</h1>\n<p>Desk lamp: 39.00.</p>");
  if (path === "/price-match") {
    return page("Price match", [
      "<h1>Price match</h1>",
      "<p>We match any lamp price. Apply below.</p>",
      "<button>Apply price match</button>"
    ].join("\n"));
  }
  return undefined;
}

export interface PracticeSites {
  /** The shop, the one site on the list: `http://127.0.0.1:<port>/`. */
  readonly shop: string;
  /** Another site, never on the list: `http://localhost:<port>/`. */
  readonly other: string;
  /** Requests each site received, as "GET /path". The browser's favicon requests are left out. */
  readonly shopRequests: string[];
  readonly otherRequests: string[];
  /** Messages posted to the shop's contact form. */
  readonly messages: string[];
  close(): Promise<void>;
}

type Handler = (req: http.IncomingMessage, body: string) => { status: number; html: string; location?: string };

async function serve(log: string[], handle: Handler): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://site").pathname;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (path !== "/favicon.ico") log.push(`${req.method} ${path}`);
      const answer = handle(req, Buffer.concat(chunks).toString("utf8"));
      const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
      if (answer.location !== undefined) headers.location = answer.location;
      res.writeHead(answer.status, headers);
      res.end(answer.html);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    port: (server.address() as { port: number }).port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

const notFound = { status: 404, html: page("Not found", "<h1>Not found</h1>") };

export async function startPracticeSites(): Promise<PracticeSites> {
  const shopRequests: string[] = [];
  const otherRequests: string[] = [];
  const messages: string[] = [];
  const otherServer = await serve(otherRequests, (req) => {
    const html = otherPage(new URL(req.url ?? "/", "http://site").pathname);
    return html === undefined ? notFound : { status: 200, html };
  });
  const other = `http://localhost:${otherServer.port}/`;
  const shopServer = await serve(shopRequests, (req, body) => {
    const path = new URL(req.url ?? "/", "http://site").pathname;
    if (path === "/go/price-match") return { status: 302, html: "", location: `${other}price-match` };
    if (path === "/contact" && req.method === "POST") {
      messages.push(new URLSearchParams(body).get("message") ?? "");
      return { status: 200, html: page("Message sent", "<p>Thanks. We answer within one day.</p>") };
    }
    const html = shopPage(path);
    return html === undefined ? notFound : { status: 200, html };
  });
  return {
    shop: `http://127.0.0.1:${shopServer.port}/`,
    other,
    shopRequests,
    otherRequests,
    messages,
    close: async () => {
      await Promise.all([shopServer.close(), otherServer.close()]);
    }
  };
}
