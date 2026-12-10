(function () {
  "use strict";
  var mc = navigator.modelContext || document.modelContext;
  if (!mc || typeof mc.registerTool !== "function") return;
  var root = window.OMEGA_ROOT || "";
  var site = new URL(root || "./", location.href).href;
  var engine = null;

  function loadEngine() {
    if (window.OmegaSearch && OmegaSearch.search) return Promise.resolve();
    return (engine = engine || new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = root + "search/engine.js";
      script.onload = resolve;
      script.onerror = function () {
        engine = null;
        reject(new Error("the search engine did not load"));
      };
      document.head.appendChild(script);
    }));
  }

  function result(value) {
    return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
  }

  function failure(error) {
    return { isError: true, content: [{ type: "text", text: String((error && error.message) || error) }] };
  }

  var absolute = function (path) {
    return new URL(path, site).href;
  };

  mc.registerTool({
    name: "search_docs",
    description:
      "Search the Omega documentation on this site. Returns the best pages, each with its matching sections: " +
      "title, URL and a short lead. Ranking is the site's own search. Cite the URL you use.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words, an identifier, an env var, a CLI flag or an error message" },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "Most pages to return (default 5)" }
      },
      required: ["query"]
    },
    annotations: { readOnlyHint: true },
    execute: function (input) {
      var limit = Math.min(Math.max(Number(input && input.limit) || 5, 1), 10);
      return loadEngine()
        .then(function () {
          return OmegaSearch.search(String((input && input.query) || ""));
        })
        .then(function (found) {
          return result(
            found.pages.slice(0, limit).map(function (page) {
              return {
                title: page.title,
                url: absolute(page.path),
                section: page.crumb,
                hits: page.hits.map(function (hit) {
                  return { title: hit.title, url: absolute(hit.path), lead: hit.lead };
                })
              };
            })
          );
        })
        .catch(failure);
    }
  });

  mc.registerTool({
    name: "get_page",
    description:
      "Read one page of the Omega documentation as Markdown (its .md twin), by its path on this site, " +
      "for example guides/tools or cookbook/01-first-agent. Works when the site is served over http(s).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "The page path, with or without .html or .md" } },
      required: ["path"]
    },
    annotations: { readOnlyHint: true },
    execute: function (input) {
      var path = String((input && input.path) || "")
        .replace(/^\/+/, "")
        .replace(/#.*$/, "")
        .replace(/\.(html|md)$/, "");
      if (!/^[\w.-]+(\/[\w.-]+)*$/.test(path) || /(^|\/)\.\.?(\/|$)/.test(path)) {
        return Promise.resolve(failure("get_page takes a page path on this site, such as guides/tools"));
      }
      return fetch(absolute(path + ".md"))
        .then(function (response) {
          if (!response.ok) throw new Error("no page " + path + " (HTTP " + response.status + ")");
          return response.text();
        })
        .then(result, failure);
    }
  });
})();
