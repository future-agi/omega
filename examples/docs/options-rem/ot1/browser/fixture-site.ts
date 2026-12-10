// A small web site on loopback for the browser tool-input examples. Each page reports what happened to
// it in its title, so an example can print the effect of one argument from the result it gets back:
//   /            an order page (the governed agent's run options)
//   /controls    buttons, a disabled button, a drop zone, a hover menu and two text fields
//   /search      the search results the /controls search box submits to
//   /form        a checkout form (text, select, checkbox, radio) that submits to /submitted
//   /feed        a 4,100 px page (a 40 px heading, ten 400 px posts, a 60 px footer) that reports
//                its scroll position
//   /keys        a page that reports each key press
//   /visits      a page that counts how many times the server served it
//   /slow        a report that replaces "Loading report" with "Report ready" after 800 ms
//   /people      a list of people, with a hidden admin menu; /people/<n> is one person's record
//   /sales       a table paginated in the page (three pages) and a second table of targets
//   /ledger      a table of 150 rows
//   /dashboard   a page that logs to the console and makes two requests to /api/*
//   /diagnose    a page that logs a message, a warning and an error, and requests /api/items,
//                /api/stock and /gone (a 404)
//   /login       a sign-in form; /session?user=<name> sets a session cookie and redirects to /whoami,
//                which says who the cookie signs in
//   /files       a link to /orders.csv, which the server sends as an attachment (a download);
//                /downloads says how many times it sent that file
// Tests start it; the examples only receive its URL.
import http from "node:http";

const page = (title: string, body: string, head = "") =>
  `<!doctype html><html><head><title>${title}</title>${head}</head><body>${body}</body></html>`;

const PEOPLE = [
  { name: "Ada Lovelace", team: "Engines", email: "ada@example.com", id: "E-1001", status: "Active" },
  { name: "Grace Hopper", team: "Compilers", email: "grace@example.com", id: "E-1002", status: "Active" },
  { name: "Alan Turing", team: "Engines", email: "alan@example.com", id: "E-1003", status: "On leave" },
  { name: "Edsger Dijkstra", team: "Algorithms", email: "edsger@example.com", id: "E-1004", status: "Active" }
];

/** Three pages of sales rows: [region, rep, amount]. */
export const SALES_PAGES = [
  [["North", "Ann", "100"], ["South", "Bo", "250"], ["North", "Cy", "50"], ["East", "Di", "75"]],
  [["South", "Ed", "125"], ["North", "Fi", "200"], ["East", "Gus", "300"], ["South", "Hal", "25"]],
  [["North", "Ivy", "60"], ["East", "Jo", "40"], ["South", "Kim", "90"], ["North", "Lu", "10"]]
];

const PAGES: Record<string, string> = {
  "/": page(
    "Order status",
    `<h1>Order status</h1><p>Order 1042 shipped on 2026-09-20.</p><a href="/orders">All orders</a>`
  ),
  "/controls": page(
    "Controls",
    `<h1>Controls</h1>
<button>Save</button> <button>Ship</button> <button disabled>Refund</button>
<p>Shipping address: 1 Harbour Road</p>
<div id="pad" style="position:absolute;left:400px;top:100px;width:200px;height:100px;background:#eee">Drop zone</div>
<nav><span id="account">Account</span>
<ul id="account-menu" hidden><li><a href="/profile">Profile</a></li></ul></nav>
<label>Note <input name="note" value="draft"></label>
<form action="/search"><label>Search <input name="q"></label></form>
<script>
const say = (event) => { document.title = event; };
for (const button of document.querySelectorAll("button")) {
  button.addEventListener("click", () => say("clicked " + button.textContent));
  button.addEventListener("contextmenu", (e) => { e.preventDefault(); say("right-clicked " + button.textContent); });
}
document.getElementById("pad").addEventListener("click", (e) => say("clicked the drop zone at " + e.clientX + "," + e.clientY));
document.getElementById("account").addEventListener("mouseenter", () => { document.getElementById("account-menu").hidden = false; });
document.querySelector("[name=note]").addEventListener("input", (e) => say("note is " + JSON.stringify(e.target.value)));
</script>`
  ),
  "/form": page(
    "Checkout",
    `<h1>Checkout</h1>
<form action="/submitted">
<label>Name <input name="name"></label>
<label>Country <select name="country"><option value="us">United States</option><option value="nl">Netherlands</option></select></label>
<label><input type="checkbox" name="gift"> Gift wrap</label>
<fieldset><legend>Delivery</legend>
<label><input type="radio" name="speed" value="standard" checked> Standard</label>
<label><input type="radio" name="speed" value="express"> Express</label>
</fieldset>
<button type="submit">Place order</button>
</form>
<script>document.querySelector("select").addEventListener("change", (e) => { document.title = "country " + e.target.value; });</script>`
  ),
  "/feed": page(
    "Feed",
    `<h1>Feed</h1>
${Array.from({ length: 10 }, (_, i) => `<p id="item-${i + 1}" style="height:400px;margin:0">Post ${i + 1}</p>`).join("\n")}
<footer id="footer">End of feed</footer>
<script>addEventListener("scroll", () => { document.title = "scrollY " + Math.round(scrollY); });</script>`,
    `<style>html{scroll-behavior:auto}body{margin:0}h1{height:40px;margin:0}footer{height:60px}</style>`
  ),
  "/keys": page(
    "Keys",
    `<h1>Shortcuts</h1><p>Press a key.</p>
<script>addEventListener("keydown", (e) => {
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
  document.title = "keydown " + (e.ctrlKey ? "Control+" : "") + (e.shiftKey ? "Shift+" : "") + e.key;
});</script>`
  ),
  "/slow": page(
    "Report",
    `<h1>Monthly report</h1><p id="status">Loading report</p>
<script>setTimeout(() => {
  document.getElementById("status").remove();
  const ready = document.createElement("p");
  ready.id = "ready";
  ready.textContent = "Report ready: 12 orders";
  document.body.append(ready);
}, 800);</script>`
  ),
  "/people": page(
    "People",
    `<nav><a href="/people">People</a> <a href="/teams?sort=name">Teams</a>
<div class="flyout" hidden><a href="/admin/billing?token=abc123">Billing</a> <a href="/admin/audit">Audit log</a></div></nav>
<h1>People</h1>
<ul>
${PEOPLE.map((p, i) => `<li class="person" id="person-${i + 1}"><a class="name" href="/people/${i + 1}?from=list">${p.name}</a> <span class="team">${p.team}</span></li>`).join("\n")}
<li class="person" hidden><a class="name" href="/people/9">Former Employee</a> <span class="team">Engines</span></li>
</ul>`
  ),
  "/sales": page(
    "Sales",
    `<h1>Sales</h1>
<table id="sales"><thead><tr><th>Region</th><th>Rep</th><th>Amount</th></tr></thead><tbody></tbody></table>
<p id="pager">Page 1 of 3</p>
<button id="prev">Previous</button> <button id="next">Next</button>
<h2>Targets</h2>
<table><thead><tr><th>Region</th><th>Target</th></tr></thead><tbody>
<tr><td>North</td><td>400</td></tr><tr><td>South</td><td>500</td></tr><tr><td>East</td><td>450</td></tr>
</tbody></table>
<script>
const pages = ${JSON.stringify(SALES_PAGES)};
let current = 0;
const render = () => {
  document.querySelector("#sales tbody").innerHTML = pages[current]
    .map((row) => "<tr>" + row.map((cell) => "<td>" + cell + "</td>").join("") + "</tr>").join("");
  document.getElementById("pager").textContent = "Page " + (current + 1) + " of " + pages.length;
  document.getElementById("prev").disabled = current === 0;
  document.getElementById("next").disabled = current === pages.length - 1;
};
document.getElementById("prev").addEventListener("click", () => { current -= 1; render(); });
document.getElementById("next").addEventListener("click", () => { current += 1; render(); });
render();
</script>`
  ),
  "/ledger": page(
    "Ledger",
    `<h1>Ledger</h1><table><thead><tr><th>Entry</th><th>Amount</th></tr></thead><tbody>
${Array.from({ length: 150 }, (_, i) => `<tr><td>${i + 1}</td><td>${(i % 7) + 1}</td></tr>`).join("\n")}
</tbody></table>`
  ),
  "/files": page("Files", `<h1>Files</h1><a href="/orders.csv">Download orders</a>`),
  "/login": page(
    "Sign in",
    `<h1>Sign in</h1><form action="/session"><label>Name <input name="user"></label></form>`
  ),
  "/diagnose": page(
    "Diagnose",
    `<h1>Diagnose</h1><p id="status">Loading</p>
<script>
console.log("diagnose loaded");
console.warn("session token=abc123 expires soon");
console.error("stock is unavailable");
const read = (url) => fetch(url).then((response) => response.text());
Promise.allSettled([read("/api/items?key=secret-2"), read("/api/stock"), read("/gone")]).then(() => {
  document.getElementById("status").textContent = "Ready";
});
</script>`
  ),
  "/dashboard": page(
    "Dashboard",
    `<h1>Dashboard</h1><p id="status">Loading</p>
<script>
console.log("dashboard loaded");
console.warn("session token=abc123 expires soon");
Promise.all([fetch("/api/orders?key=secret-1"), fetch("/api/stock")]).then(() => {
  document.getElementById("status").textContent = "Ready";
  console.log("2 requests done");
});
</script>`
  )
};

/** One person's record: a definition list, a table row and a form field. /people/3's status renders late. */
function personPage(index: number): string | undefined {
  const person = PEOPLE[index - 1];
  if (person === undefined) return undefined;
  const status = index === 3
    ? `<table><tr><th>Status</th><td id="status"></td></tr></table>
<script>setTimeout(() => { document.getElementById("status").textContent = ${JSON.stringify(person.status)}; }, 1500);</script>`
    : `<table><tr><th>Status</th><td>${person.status}</td></tr></table>`;
  return page(
    person.name,
    `<h1>${person.name}</h1>
<dl><dt>Email</dt><dd>${person.email}</dd><dt>Employee ID</dt><dd>${person.id}</dd></dl>
${status}
<label>Phone <input value="+1 555 0100"></label>`
  );
}

export interface FixtureSite {
  readonly url: string;
  readonly origin: string;
  close(): Promise<void>;
}

export async function startFixtureSite(): Promise<FixtureSite> {
  let visits = 0;
  let downloads = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    const send = (status: number, body: string, type = "text/html; charset=utf-8") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    if (url.pathname === "/favicon.ico") return send(204, "");
    if (url.pathname.startsWith("/api/")) return send(200, JSON.stringify({ ok: true }), "application/json");
    if (url.pathname === "/visits") {
      visits += 1;
      return send(200, page(`Visit ${visits}`, `<h1>Visit ${visits}</h1>`));
    }
    if (url.pathname === "/orders.csv") {
      downloads += 1;
      const csv = "order,shipped\n1042,2026-09-20\n";
      res.writeHead(200, {
        "content-type": "text/csv",
        "content-disposition": 'attachment; filename="orders.csv"',
        "content-length": String(Buffer.byteLength(csv))
      });
      return res.end(csv);
    }
    if (url.pathname === "/downloads") {
      const times = downloads === 1 ? "1 time" : `${downloads} times`;
      return send(200, page("Downloads", `<h1>orders.csv sent ${times}</h1>`));
    }
    if (url.pathname === "/session") {
      const user = url.searchParams.get("user") ?? "";
      res.writeHead(302, {
        location: "/whoami",
        "set-cookie": `session=${encodeURIComponent(user)}; Path=/; HttpOnly; SameSite=Lax`
      });
      return res.end();
    }
    if (url.pathname === "/whoami") {
      const session = /(?:^|;\s*)session=([^;]*)/.exec(req.headers.cookie ?? "")?.[1];
      const who = session ? `Signed in as ${decodeURIComponent(session)}` : "Signed out";
      return send(200, page("Who am I", `<h1>${who}</h1>`));
    }
    if (url.pathname === "/search") {
      return send(200, page("Search results", `<h1>Results for ${url.searchParams.get("q") ?? ""}</h1>`));
    }
    if (url.pathname === "/submitted") {
      const fields = [...url.searchParams].map(([key, value]) => `${key}=${value}`).join(", ");
      return send(200, page("Order placed", `<h1>Order placed</h1><p>${fields}</p>`));
    }
    const person = /^\/people\/(\d+)$/.exec(url.pathname);
    const body = person ? personPage(Number(person[1])) : PAGES[url.pathname];
    send(body === undefined ? 404 : 200, body ?? page("Not found", "<h1>Not found</h1>"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/`,
    origin,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
