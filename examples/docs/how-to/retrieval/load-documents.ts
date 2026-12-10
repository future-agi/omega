import { basename } from "node:path";
import { loadDocuments, type LoadedDocument } from "@omega/core";
// The web loaders come from the package root as well.
import { crawlWebSite, loadWebPage, type WebPageFetch } from "@omega/core";

/** Load PDF, HTML, Word and PowerPoint files (and text, CSV, JSON and Markdown) by extension. */
export async function loadFiles(paths: string[]): Promise<LoadedDocument[]> {
  const docs: LoadedDocument[] = [];
  for (const path of paths) {
    docs.push(...await loadDocuments(path, { maxBytes: 20 * 1024 * 1024 })); // (1)
  }
  return docs;
}

/** Load one web page, with a time limit and a size limit. */
export async function loadPage(url: string, fetch: WebPageFetch = globalThis.fetch): Promise<LoadedDocument[]> {
  return loadWebPage(url, { fetch, timeoutMs: 10_000, maxBytes: 1_000_000 }); // (1)
}

/** Crawl a site from one URL: its own origin only, at most 20 pages, two links deep. */
export async function loadSite(url: string, fetch: WebPageFetch = globalThis.fetch): Promise<LoadedDocument[]> {
  return crawlWebSite(url, { fetch, maxPages: 20, maxDepth: 2 }); // (1)
}

/** Where a document came from: its file name or URL, and its page or slide. */
export function label(doc: LoadedDocument): string {
  const { source, page, slide } = doc.metadata;
  const name = String(source).startsWith("http") ? String(source) : basename(String(source));
  return page !== undefined ? `${name} p${page}` : slide !== undefined ? `${name} s${slide}` : name;
}

/** Load the files, then crawl the site, and print the first line of each document. */
export async function main(paths: string[], site?: string, fetch?: WebPageFetch) {
  const docs = [...await loadFiles(paths), ...(site === undefined ? [] : await loadSite(site, fetch))];
  for (const doc of docs) console.log(`${label(doc)}: ${doc.pageContent.split("\n")[0]}`);
  return docs;
}

if (process.argv[1] === import.meta.filename) await main(process.argv.slice(2));
