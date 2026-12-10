/**
 * @module search/engine
 *
 * Builds `search/engine.js`, the only search code a reader downloads, and only when they
 * open search: search/tokenize.mjs, search/query.mjs and search/client.js in one classic
 * script (not a module: module scripts do not load from `file://`). The first two are
 * the same files the index is built with, so tokenising and ranking cannot drift
 * between the build and the browser; tests/search.test.mjs runs the emitted file.
 *
 * For the browser, each file loses its own-line comments, its sibling imports (the
 * three share one function scope) and its `export` keywords. Anything else that only
 * a module can do fails the build here rather than in a reader's browser.
 */

import { readFileSync } from "node:fs";

/** The files that go into the engine, in order; the .mjs ones may import only each other. */
export const ENGINE_SOURCES = ["tokenize.mjs", "query.mjs", "client.js"];

/** One source file as browser code. */
export function browserSource(text, name) {
  const body = text
    .replace(/^[ \t]*\/\*[\s\S]*?\*\/[ \t]*\n/gm, "")
    .replace(/^[ \t]*\/\/.*\n/gm, "")
    .replace(/^import \{[^}]*\} from "\.\/([\w-]+\.mjs)";\n/gm, (line, from) => {
      if (!ENGINE_SOURCES.includes(from)) throw new Error(`search/${name} imports ${from}, which the browser engine does not include`);
      return "";
    })
    .replace(/^export (?=(?:function|const|let) )/gm, "");
  const leftover = /^\s*(import|export)\b.*$/m.exec(body);
  if (leftover) throw new Error(`search/${name}: \`${leftover[0].trim()}\` cannot run in the browser engine`);
  return body.replace(/^[ \t]+/gm, "").replace(/\n{2,}/g, "\n");
}

/** The text of `search/engine.js`. */
export function engineScript() {
  const parts = ENGINE_SOURCES.map((name) => browserSource(readFileSync(new URL(name, import.meta.url), "utf8"), name));
  return `/* Omega docs search, loaded on demand. Source: docs/public-docs/site/search/ */\n(function () {\n"use strict";\n${parts.join("")}})();\n`;
}
