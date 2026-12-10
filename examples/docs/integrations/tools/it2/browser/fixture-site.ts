// A small web site on loopback for the browser examples: an order page, a page with a table and a
// form, a page with two tables, a long article, a page that describes the browser, a page whose
// link opens a new tab, a page whose image takes 1.5 seconds, and a page that echoes the session
// cookie. Tests start it; the examples only receive its URL.
import http from "node:http";

const PAGES: Record<string, string> = {
  "/": `<!doctype html><html><head><title>Order status</title></head><body>
<h1>Order status</h1>
<p>Order 1042 shipped on 2026-09-20.</p>
<a href="/orders">All orders</a>
<button>Track package</button>
</body></html>`,
  "/orders": `<!doctype html><html><head><title>All orders</title></head><body>
<h1>All orders</h1>
<table><thead><tr><th>Order</th><th>Status</th></tr></thead><tbody>
${Array.from({ length: 30 }, (_, i) => `<tr><td>${1020 + i}</td><td>${i % 3 === 0 ? "shipped" : "packing"}</td></tr>`).join("\n")}
</tbody></table>
<form><label>Search <input name="q"></label><button type="submit">Find</button></form>
</body></html>`,
  "/reports": `<!doctype html><html><head><title>Reports</title></head><body>
<h1>Reports</h1>
<table><thead><tr><th>Note</th><th>Order</th></tr></thead><tbody>
<tr><td>Left the Rotterdam depot on 2026-09-19</td><td>1042</td></tr>
</tbody></table>
<table><thead><tr><th>Returned</th></tr></thead><tbody><tr><td>1031</td></tr></tbody></table>
</body></html>`,
  "/article": `<!doctype html><html><head><title>Release notes</title></head><body>
<h1>Release notes</h1>
${Array.from({ length: 40 }, (_, i) => `<p>Change ${i + 1}: the order service now retries failed shipments once.</p>`).join("\n")}
${Array.from({ length: 6 }, (_, i) => `<a href="/orders?page=${i + 1}">Page ${i + 1}</a>`).join("\n")}
</body></html>`,
  "/viewport": `<!doctype html><html><head><title>Viewport</title></head><body>
<p id="size"></p>
<script>document.getElementById("size").textContent =
  "viewport " + innerWidth + "x" + innerHeight + ", language " + navigator.language +
  ", gc: " + typeof globalThis.gc;</script>
</body></html>`,
  "/track": `<!doctype html><html><head><title>Tracking</title></head><body>
<h1>Tracking</h1>
<a href="/orders" target="_blank">All orders in a new tab</a>
</body></html>`,
  "/gallery": `<!doctype html><html><head><title>Gallery</title></head><body>
<h1>Gallery</h1>
<img src="/slow.png" alt="Weekly orders chart">
</body></html>`
};

/** A 1x1 PNG, served by `/slow.png` after SLOW_IMAGE_MS, so the page's load event waits for it. */
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);
export const SLOW_IMAGE_MS = 1_500;

/** `/whoami` answers with the `session` cookie the browser sent, or says it is signed out. */
function whoami(cookie: string | undefined): string {
  const session = /(?:^|;\s*)session=([^;]*)/.exec(cookie ?? "")?.[1];
  const text = session === undefined ? "Signed out" : `Signed in as ${session}`;
  return `<!doctype html><html><head><title>Account</title></head><body><p>${text}</p></body></html>`;
}

export interface FixtureSite {
  readonly url: string;
  readonly origin: string;
  readonly requests: string[];
  close(): Promise<void>;
}

export async function startFixtureSite(): Promise<FixtureSite> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    requests.push(path);
    if (path === "/slow.png") {
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { "content-type": "image/png" });
        res.end(PIXEL);
      }, SLOW_IMAGE_MS).unref();
      return;
    }
    const page = path === "/whoami" ? whoami(req.headers.cookie) : PAGES[path];
    res.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
    res.end(page ?? "<h1>Not found</h1>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/`,
    origin,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
