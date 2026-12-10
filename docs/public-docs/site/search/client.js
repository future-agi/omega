/*
 * The browser half of site search: loading index files on demand, and the search
 * dialog. Not a module: search/engine.mjs puts it after search/tokenize.mjs and
 * search/query.mjs in one function scope, so their functions are in scope here.
 *
 * The site script (assets/js/40-search.js) loads search/engine.js the first time a
 * reader opens search, then calls OmegaSearch.open(query, elementToRefocus).
 * OmegaSearch.search(text) resolves to { result, pages } without touching the page,
 * which is how tests/search.test.mjs runs this file in Node. `OmegaSearch.inject(src,
 * onError)` loads one index file; a caller may set it before this file runs.
 */

const searchRoot = window.OMEGA_ROOT || "";
const S = window.OmegaSearch || (window.OmegaSearch = {});
const RESULT_PAGES = 10;
const HITS_PER_PAGE = 3;
// Wait this long after a keystroke before searching, so fast typing does not load the
// page tables of every prefix on the way.
const TYPING_PAUSE_MS = 80;
const loadedFiles = Object.create(null);
const waitingFor = Object.create(null);
const requested = Object.create(null);

S.inject =
  S.inject ||
  function (src, onError) {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onerror = onError;
    document.head.appendChild(script);
  };

S.add = function (name, data) {
  loadedFiles[name] = name.indexOf("t-") === 0 ? decodeShard(data) : data;
  if (waitingFor[name]) waitingFor[name](loadedFiles[name]);
  delete waitingFor[name];
};

function need(name) {
  if (!requested[name]) {
    requested[name] = new Promise((resolve, reject) => {
      if (loadedFiles[name]) return resolve(loadedFiles[name]);
      waitingFor[name] = resolve;
      S.inject(searchRoot + "search/" + name + ".js", () => {
        delete requested[name];
        reject(new Error("search/" + name + ".js did not load"));
      });
    });
  }
  return requested[name];
}

// Load the shards a query needs. A word that may be a typo needs more shards once its own
// are loaded (search/query.mjs, wordShards), so load until nothing new is asked for.
function loadShards(meta, text) {
  const view = indexView(meta, (key) => loadedFiles[shardName(key)]);
  const missing = neededShards(meta, text, view).filter((key) => !loadedFiles[shardName(key)]);
  if (missing.length === 0) return Promise.resolve(view);
  return Promise.all(missing.map((key) => need(shardName(key)))).then(() => loadShards(meta, text));
}

S.search = function (text) {
  return need("meta").then((meta) =>
    loadShards(meta, text).then((view) => {
      const result = rank(view, text);
      const shown = result.pages.slice(0, RESULT_PAGES).map((group) => ({ page: group.page, score: group.score, hits: group.hits.slice(0, HITS_PER_PAGE) }));
      return Promise.all(shown.map((group) => need("d-" + group.page))).then(() => ({
        result,
        help: meta.help,
        pages: describe(meta, (page) => loadedFiles["d-" + page], { pages: shown })
      }));
    })
  );
};

let dialog = null;
let input = null;
let list = null;
let statusLine = null;
let returnTo = null;
let options = [];
let active = -1;
let ticket = 0;
let typingTimer = 0;
let enterPending = false;
let searching = false;

function escapeText(text) {
  return String(text).replace(/[&<>"']/g, (character) => "&#" + character.charCodeAt(0) + ";");
}

function highlighter(words) {
  const terms = [];
  words.forEach((word) => [word.term].concat(word.tokens).forEach((term) => terms.indexOf(term) < 0 && terms.push(term)));
  terms.sort((left, right) => right.length - left.length);
  return terms.length ? new RegExp("(" + terms.map((term) => term.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")).join("|") + ")", "gi") : null;
}

function marked(text, pattern) {
  if (!pattern) return escapeText(text);
  return String(text)
    .split(pattern)
    .map((part, index) => (index % 2 ? "<mark>" + escapeText(part) + "</mark>" : escapeText(part)))
    .join("");
}

function select(index) {
  if (active >= 0 && options[active]) options[active].setAttribute("aria-selected", "false");
  active = index;
  const option = options[active];
  if (!option) return input.removeAttribute("aria-activedescendant");
  option.setAttribute("aria-selected", "true");
  input.setAttribute("aria-activedescendant", option.id);
  if (option.scrollIntoView) option.scrollIntoView({ block: "nearest" });
}

function render(text, found) {
  const pattern = highlighter(found.result.words);
  const help = found.help.map((entry) => '<a href="' + escapeText(searchRoot + entry[1]) + '">' + escapeText(entry[0]) + "</a>").join(" or ");
  let html = "";
  let count = 0;
  if (!found.result.complete || !found.pages.length) {
    html +=
      '<p class="osr-empty">' +
      (found.pages.length ? "No page matches every word of “" + escapeText(text.trim()) + "”. Close matches:" : "No results for “" + escapeText(text.trim()) + "”.") +
      (help ? " See " + help + "." : "") +
      "</p>";
  }
  found.pages.forEach((page, pageIndex) => {
    html += '<div class="osr-group" role="group" aria-labelledby="osr-g' + pageIndex + '"><div class="osr-page" id="osr-g' + pageIndex + '">';
    html += (page.crumb ? '<span class="osr-crumb">' + escapeText(page.crumb) + " › </span>" : "") + escapeText(page.title) + "</div>";
    page.hits.forEach((hit) => {
      html += '<a class="osr-hit" role="option" aria-selected="false" id="osr-o' + count++ + '" href="' + escapeText(searchRoot + hit.path) + '">';
      html += '<span class="osr-title">' + marked(hit.title, pattern) + (hit.parent ? '<span class="osr-parent"> · ' + escapeText(hit.parent) + "</span>" : "") + "</span>";
      html += (hit.lead ? '<span class="osr-lead">' + marked(hit.lead, pattern) + "</span>" : "") + "</a>";
    });
    html += "</div>";
  });
  list.innerHTML = html;
  options = Array.prototype.slice.call(list.querySelectorAll(".osr-hit"));
  active = -1;
  if (options.length) select(0);
  if (enterPending) {
    enterPending = false;
    if (options[0]) {
      close(true);
      window.location.href = options[0].href;
      return;
    }
  }
  statusLine.textContent = found.result.complete && count ? count + (count === 1 ? " result" : " results") : "";
}

function run() {
  const text = input.value;
  const mine = ++ticket;
  if (!queryTerms(text).length) {
    enterPending = false;
    searching = false;
    list.innerHTML = "";
    options = [];
    select(-1);
    statusLine.textContent = "Search pages, headings, identifiers, env vars and --flags.";
    return;
  }
  if (!loadedFiles.meta) statusLine.textContent = "Loading the search index…";
  searching = true;
  S.search(text).then(
    (found) => {
      if (mine !== ticket) return;
      searching = false;
      render(text, found);
    },
    (error) => {
      if (mine !== ticket) return;
      searching = false;
      enterPending = false;
      list.innerHTML = "";
      options = [];
      statusLine.textContent = "Search is unavailable: " + error.message;
    }
  );
}

function close(navigating) {
  if (!dialog || dialog.hidden) return;
  dialog.hidden = true;
  document.documentElement.classList.remove("osr-open");
  if (navigating !== true && returnTo && returnTo.focus) returnTo.focus();
}

function keydown(event) {
  if (event.key === "Escape") {
    event.preventDefault();
    close();
  } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && options.length) {
    event.preventDefault();
    select((active + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
  } else if (event.key === "Enter" && event.target === input && (typingTimer || searching)) {
    // The results on screen are for an older query: open the first result of this one.
    event.preventDefault();
    enterPending = true;
    if (typingTimer) {
      clearTimeout(typingTimer);
      typingTimer = 0;
      run();
    }
  } else if (event.key === "Enter" && event.target === input && options[active]) {
    event.preventDefault();
    close(true);
    window.location.href = options[active].href;
  } else if (event.key === "Tab") {
    const focusable = Array.prototype.slice.call(dialog.querySelectorAll("input, button, a[href]"));
    const at = focusable.indexOf(document.activeElement);
    if (event.shiftKey ? at <= 0 : at === focusable.length - 1) {
      event.preventDefault();
      focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
    }
  }
}

function build() {
  dialog = document.createElement("div");
  dialog.className = "osr";
  dialog.hidden = true;
  dialog.innerHTML =
    '<div class="osr-backdrop"></div><div class="osr-panel" role="dialog" aria-modal="true" aria-label="Search the docs">' +
    '<div class="osr-bar"><input class="osr-input" type="search" placeholder="Search the docs" aria-label="Search the docs" role="combobox" ' +
    'aria-expanded="true" aria-controls="osr-list" aria-autocomplete="list" autocomplete="off" spellcheck="false">' +
    '<button class="osr-close" type="button" aria-label="Close search">Esc</button></div>' +
    '<div class="osr-status" role="status" aria-live="polite"></div><div class="osr-list" id="osr-list" role="listbox" aria-label="Search results"></div>' +
    '<div class="osr-foot"><kbd>↑</kbd><kbd>↓</kbd> move <kbd>Enter</kbd> open <kbd>Esc</kbd> close</div></div>';
  document.body.appendChild(dialog);
  input = dialog.querySelector(".osr-input");
  list = dialog.querySelector(".osr-list");
  statusLine = dialog.querySelector(".osr-status");
  dialog.querySelector(".osr-backdrop").addEventListener("click", close);
  dialog.querySelector(".osr-close").addEventListener("click", close);
  input.addEventListener("input", () => {
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => {
      typingTimer = 0;
      run();
    }, TYPING_PAUSE_MS);
  });
  dialog.addEventListener("keydown", keydown);
  list.addEventListener("click", (event) => event.target.closest && event.target.closest("a") && close(true));
}

S.open = function (text, from) {
  if (!dialog) build();
  if (dialog.hidden) returnTo = from && from !== document.body ? from : null;
  dialog.hidden = false;
  document.documentElement.classList.add("osr-open");
  if (text) input.value = text;
  input.focus();
  if (text) input.setSelectionRange(input.value.length, input.value.length);
  else input.select();
  run();
};
