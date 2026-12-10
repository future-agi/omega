/*
 * The browser half of the search additions (docs v2 A4.11): facet chips with result
 * counts, the command menu while the query is empty, and "Ask your coding agent" when
 * nothing matches. Not a module: search/extended.mjs puts search/facets.mjs and
 * search/commands.mjs before it in one function scope as `search/extra.js`, and the
 * loader it appends to `search/engine.js` (EXTRA_LOADER) loads that file on the first
 * OmegaSearch.open, so no page loads it before a reader opens search. The whole file is
 * capped at 8 KB (EXTRA_CHUNK_BUDGET), which is why the code below is terse.
 *
 * It uses only the dialog's public surface (search/client.js): OmegaSearch.search, .add
 * and .inject, and the dialog's elements. It wraps OmegaSearch.search to see each result
 * of the dialog's own query before the dialog draws it, and draws into boxes of its own
 * above and below `.osr-list`, which the dialog never clears. Other callers of
 * OmegaSearch.search (WebMCP, for one) get the plain results.
 *
 * It adds OmegaSearch.filtered(text, selected): a search kept to the selected facet
 * values (search/facets.mjs), described the way the dialog describes results: the first
 * 10 pages, 3 sections each.
 */

const xS = window.OmegaSearch || (window.OmegaSearch = {});
const xRoot = window.OMEGA_ROOT || "";
const xFiles = {};
const xWait = {};
const xSel = [-1, -1, -1, -1];
// The dialog, its input, this file's three boxes, and the chip to focus after a redraw.
let xD, xIn, xTop, xEnd, xLive, xRefocus;
// How many commands are shown (0 while results are), and which one is active.
let xCmds = 0;
let xAt = -1;

// Keep the index files this file reads (the dialog keeps its own copies in a closure).
const xAdd = xS.add;
xS.add = function (name, data) {
  if (/^(meta|x-data|d-)/.test(name)) xFiles[name] = data;
  const waiting = xWait[name] || [];
  delete xWait[name];
  if (name !== "x-data" && xAdd) xAdd(name, data);
  waiting.forEach((done) => done(data));
};

function xNeed(name) {
  if (xFiles[name]) return Promise.resolve(xFiles[name]);
  return new Promise((done) => {
    const first = !xWait[name];
    (xWait[name] = xWait[name] || []).push(done);
    if (first) {
      xS.inject(xRoot + "search/" + name + ".js", () => {
        (xWait[name] || []).forEach((fail) => fail(null));
        delete xWait[name];
      });
    }
  });
}

const xEsc = (text) => String(text).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const xTyping = () => /\S/.test(xIn.value);
const xAbs = (path) => new URL(xRoot + path, location.href).href;

const xSearch = xS.search;
xS.filtered = (text, selected) =>
  xSearch(text).then((found) =>
    xNeed("x-data").then((data) => {
      if (!data || selected.every((v) => v < 0)) return found;
      const groups = found.result.pages.filter((g) => facetKeeps(data, g.page, selected)).slice(0, 10);
      return xNeed("meta").then((meta) =>
        Promise.all(groups.map((g) => xNeed("d-" + g.page))).then(() => ({
          result: found.result,
          help: found.help,
          pages: !meta
            ? found.pages
            : groups.map((g) => {
                const p = meta.pages[g.page];
                const rows = xFiles["d-" + g.page] || [];
                return {
                  title: p[0],
                  path: p[1],
                  crumb: p[2],
                  hits: g.hits.slice(0, 3).map((h) => {
                    const r = rows[h.doc - p[3]] || [p[0], "", "", ""];
                    return { title: r[0], path: r[1] ? p[1] + "#" + r[1] : p[1], parent: r[2], lead: r[3] };
                  })
                };
              })
        }))
      );
    })
  );

xS.search = (text) =>
  !xIn || text !== xIn.value || xD.hidden ? xSearch(text) : xS.filtered(text, xSel).then((shown) => (xDraw(text, shown), shown));

function xDraw(text, shown) {
  const data = xFiles["x-data"];
  let html = "";
  xCmds = 0;
  if (data) {
    facetCounts(data, shown.result.pages.map((g) => g.page), xSel).forEach(([f, values]) => {
      if (xSel[f] >= 0 && !values.some((c) => c[0] === xSel[f])) values.push([xSel[f], 0]);
      if (values.length < 2 && xSel[f] < 0) return;
      html += "<div class=osx-row><span class=osx-facet>" + xEsc(data.facets[f][0]) + "</span>";
      values.forEach(([v, n]) => {
        html += '<button type=button class=osx-chip data-f=' + f + " data-v=" + v + " aria-pressed=" + (xSel[f] === v) + ">";
        html += xEsc(data.facets[f][1][v]) + " <span>" + n + "</span></button>";
      });
      html += "</div>";
    });
  }
  xTop.innerHTML = html && '<div class=osx-facets role=group aria-label=Filters>' + html + "</div>";
  xEnd.innerHTML =
    shown.result.complete && shown.pages.length
      ? ""
      : '<button type=button class=osx-ask data-ask="' + xEsc(text) + '">Ask your coding agent</button>' +
        "<span class=osx-note>Copies a prompt with your search, llms.txt and the docs MCP setup</span>";
  if (xRefocus) {
    (xTop.querySelector('[data-f="' + xRefocus[0] + '"][data-v="' + xRefocus[1] + '"]') || xIn).focus();
    xRefocus = null;
  }
}

function xCommands() {
  const data = xFiles["x-data"];
  if (!data || xTyping()) return;
  const items = commandItems(data.commands, xAbs, location.href);
  let group = "";
  let html = "";
  items.forEach((c, i) => {
    if (c.group !== group) html += "<div class=osx-group role=presentation>" + xEsc((group = c.group)) + "</div>";
    html += "<a class=osx-cmd role=option aria-selected=false id=osx-c" + i + ' href="' + xEsc(c.href || "#") + '"';
    html += (c.copy ? ' data-copy="' + xEsc(c.copy) + '"' : "") + (c.external ? " target=_blank rel=noopener" : "");
    html += ">" + xEsc(c.label) + "</a>";
  });
  xTop.innerHTML = "<div class=osx-cmds role=listbox aria-label=Commands>" + html + "</div>";
  xEnd.innerHTML = "";
  xCmds = items.length;
  xAt = -1;
}

// Arrow keys and Enter move through the commands while the query is empty; the dialog's
// own keys act on results only, and there are none then.
function xKeys(e) {
  const down = e.key === "ArrowDown";
  if (xTyping() || !xCmds || !(down || e.key === "ArrowUp" || (e.key === "Enter" && xAt >= 0))) return;
  e.preventDefault();
  e.stopPropagation();
  const links = xTop.querySelectorAll(".osx-cmd");
  if (e.key === "Enter") return links[xAt].click();
  if (links[xAt]) links[xAt].setAttribute("aria-selected", "false");
  xAt = xAt < 0 ? (down ? 0 : xCmds - 1) : (xAt + (down ? 1 : xCmds - 1)) % xCmds;
  links[xAt].setAttribute("aria-selected", "true");
  xIn.setAttribute("aria-activedescendant", links[xAt].id);
  links[xAt].scrollIntoView({ block: "nearest" });
}

function xCopy(text, label) {
  const done = () => {
    xLive.textContent = "Copied: " + label;
    setTimeout(() => (xLive.textContent = ""), 2500);
  };
  const manual = () => window.prompt("Copy:", text);
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, manual);
  else manual();
}

function xClick(e) {
  const target = e.target.closest(".osx-chip,.osx-cmd,.osx-ask");
  const data = xFiles["x-data"];
  if (!target || !data) return;
  if (target.className === "osx-chip") {
    const f = +target.dataset.f;
    const v = +target.dataset.v;
    xSel[f] = xSel[f] === v ? -1 : v;
    xRefocus = [f, v];
    return xIn.dispatchEvent(new Event("input"));
  }
  const ask = target.dataset.ask;
  const text = ask === undefined ? target.dataset.copy : askPrompt(ask, xAbs(data.llms), data.mcp && xAbs(data.mcp));
  if (!text) return;
  e.preventDefault();
  xCopy(text, target.textContent);
}

function xTyped() {
  if (!xTyping()) return xCommands();
  if (xCmds || !/[\p{L}\p{N}]{2}/u.test(xIn.value)) xTop.innerHTML = xEnd.innerHTML = "";
  xCmds = 0;
}

function xBox(name, parent, before) {
  const box = document.createElement("div");
  box.className = name;
  return parent.insertBefore(box, before);
}

if (typeof document !== "undefined") {
  xD = document.querySelector(".osr");
  const list = xD && xD.querySelector(".osr-list");
  if (list) {
    xIn = xD.querySelector(".osr-input");
    xTop = xBox("osx-top", list.parentNode, list);
    xEnd = xBox("osx-after", list.parentNode, list.nextSibling);
    xLive = xBox("osx-live", list.parentNode, xEnd.nextSibling);
    xLive.setAttribute("role", "status");
    xTop.addEventListener("click", xClick);
    xEnd.addEventListener("click", xClick);
    xIn.addEventListener("input", xTyped);
    xIn.addEventListener("keydown", xKeys);
    xNeed("x-data").then(() => (xTyping() ? xIn.dispatchEvent(new Event("input")) : xCommands()));
  }
}
