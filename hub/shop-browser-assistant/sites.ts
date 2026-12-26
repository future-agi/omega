// Two practice sites on loopback: a lamp shop at http://127.0.0.1:<port>/ (the one site on the list)
// and another at http://localhost:<port>/. To the allow-list and the browser they are different hosts.
import http from "node:http";

const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>\n${body}\n</body></html>`;

export const LAMPS = [
  { slug: "reading-lamp", name: "Reading lamp", price: "35.00", stock: 0, ships: "in 3 weeks" },
  { slug: "desk-lamp", name: "Desk lamp", price: "42.00", stock: 3, ships: "within 2 days" },
  { slug: "floor-lamp", name: "Floor lamp", price: "89.00", stock: 5, ships: "within 2 days" }
] as const;

function shopPage(path: string): string | undefined {
  if (path === "/") {
    const rows = LAMPS.map((lamp) => `<tr><td><a href="/lamps/${lamp.slug}">${lamp.name}</a></td><td>${lamp.price}</td><td>${lamp.stock}</td></tr>`);
    return page("Lamp shop", `<h1>Lamp shop</h1>\n<table><thead><tr><th>Lamp</th><th>Price</th><th>In stock</th></tr></thead><tbody>\n${rows.join("\n")}\n</tbody></table>`);
  }
  const lamp = LAMPS.find((item) => path === `/lamps/${item.slug}`);
  return lamp && page(lamp.name, `<h1>${lamp.name}</h1>\n<p>Price: ${lamp.price}. In stock: ${lamp.stock}. Ships ${lamp.ships}.</p>\n<a href="/">All lamps</a>`);
}

async function serve(log: string[], html: (path: string) => string | undefined) {
  const server = http.createServer((req, res) => {
    const path = URL.parse(req.url ?? "/", "http://site")?.pathname ?? "";
    if (path !== "/favicon.ico") log.push(`${req.method} ${path}`);
    const body = html(path);
    res.writeHead(body === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" }).end(body ?? page("Not found", "<h1>Not found</h1>"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { port: (server.address() as { port: number }).port, close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

export async function startPracticeSites() {
  const shopRequests: string[] = [];
  const otherRequests: string[] = [];
  const other = await serve(otherRequests, (path) => (path === "/" ? page("Lamp deals", "<h1>Lamp deals</h1>\n<p>Desk lamp: 39.00.</p>") : undefined));
  const shop = await serve(shopRequests, shopPage);
  return {
    shop: `http://127.0.0.1:${shop.port}/`,
    other: `http://localhost:${other.port}/`,
    shopRequests,
    otherRequests,
    close: async () => { await Promise.all([shop.close(), other.close()]); }
  };
}
