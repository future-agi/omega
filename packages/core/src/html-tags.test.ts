import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadHtml } from "./document-loaders.js";

/** The tag pattern loadHtml read table rows with before the scanner; kept here only to compare against. */
const OLD_HTML_TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>])*?)(\/?)>/g;

interface Tag { index: number; end: number; closing: boolean; name: string; attributes: string; selfClosing: boolean }

function oldTags(html: string): Tag[] {
  const tags: Tag[] = [];
  OLD_HTML_TAG.lastIndex = 0;
  for (let match = OLD_HTML_TAG.exec(html); match !== null; match = OLD_HTML_TAG.exec(html)) {
    tags.push({
      index: match.index, end: match.index + match[0].length, closing: match[1] === "/",
      name: match[2] ?? "", attributes: match[3] ?? "", selfClosing: match[4] === "/"
    });
  }
  return tags;
}

async function scannerTags(html: string): Promise<Tag[]> {
  const { htmlTagScanner } = await import("./html-tags.js");
  const next = htmlTagScanner(html);
  const tags: Tag[] = [];
  for (let tag = next(); tag !== null; tag = next()) tags.push({ ...tag });
  return tags;
}

/** A small seeded generator, so every run sees the same inputs. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

const PIECES = [
  "<", ">", "/", "/>", "\"", "'", "=", " ", "\r\n", "\n", "\t", "a", "p", "td", "th", "tr", "table", "thead", "tbody",
  "tfoot", "<table>", "</table>", "<thead>", "</thead>", "<tbody>", "<tr>", "</tr>", "<td>", "</td>", "<th>", "</th>",
  "<td", "<th", "<tr", " x=\"y\"", " y='z'", " t=\"<thead\"", " q='>'", " r=\"a>b\"", " s='<td>'", "=\"", "='", "<1",
  "</", "<-", "<a:b", "<x-y", "<br/>", "<br />", "<img src=\"a.png\">", "é", "İ", "中文", "😀", "Ünïcödé", "text", "1"
];

function snippet(random: () => number): string {
  const count = 1 + Math.floor(random() * 24);
  let out = "";
  for (let index = 0; index < count; index += 1) out += pick(random, PIECES);
  return out;
}

function page(random: () => number, index: number): string {
  const words = ["Alpha", "beta", "Ünïcödé", "İstanbul", "中文", "😀", "x < y", "a & b", "R&D", "Price", "$10"];
  const text = (): string => Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(random, words)).join(" ");
  const cell = (tag: string): string => `<${tag}${random() < 0.3 ? ` class="c${Math.floor(random() * 9)}" title='a>b'` : ""}>${random() < 0.15 ? "" : text()}</${tag}>`;
  const row = (tags: () => string): string => `<tr>${Array.from({ length: 1 + Math.floor(random() * 4) }, tags).join("")}</tr>`;
  const table = (depth: number): string => {
    const head = random() < 0.4 ? `<thead>${row(() => cell("th"))}${random() < 0.5 ? "</thead>" : ""}` : "";
    const firstRow = random() < 0.4 ? row(() => cell("th")) : "";
    const bodyRows = Array.from({ length: Math.floor(random() * 4) }, () => row(() => {
      if (depth < 1 && random() < 0.1) return `<td>${table(depth + 1)}</td>`;
      return cell(random() < 0.25 ? "th" : "td");
    })).join(random() < 0.5 ? "\r\n" : "\n");
    return `<table${random() < 0.3 ? " border=\"1\"" : ""}>${head}${random() < 0.5 ? "<tbody>" : ""}${firstRow}${bodyRows}</table>`;
  };
  const parts = [`<html><head><title>Page ${index} ${text()}</title></head><body>`];
  for (let block = 0; block < 2 + Math.floor(random() * 4); block += 1) {
    const roll = random();
    if (roll < 0.3) parts.push(`<h${1 + Math.floor(random() * 3)}>${text()}</h${1 + Math.floor(random() * 3)}>`);
    else if (roll < 0.55) parts.push(`<p data-x="${text()}">${text()}</p>`);
    else parts.push(table(0));
  }
  parts.push("</body></html>");
  return parts.join(random() < 0.3 ? "\r\n" : "");
}

describe("loadHtml's HTML tag scanning", () => {
  it("finds the same tags as the previous tag pattern on 20,000 generated snippets", async () => {
    const random = seeded(0x5eed);
    let compared = 0;
    for (let index = 0; index < 22_000; index += 1) {
      const html = snippet(random);
      // The previous pattern takes exponential time in the number of quotes after an unclosed tag: compare where it finishes.
      if ((html.match(/["']/g)?.length ?? 0) > 12) continue;
      expect(await scannerTags(html), JSON.stringify(html)).toEqual(oldTags(html));
      compared += 1;
    }
    expect(compared).toBeGreaterThanOrEqual(20_000);
  });

  it("reads 200 generated table and heading pages exactly as before", () => {
    const random = seeded(0xd0c5);
    const hash = createHash("sha256");
    let pages = 0;
    for (let index = 0; index < 200; index += 1) {
      const html = page(random, index);
      let output: string;
      try {
        const [doc] = loadHtml(html);
        output = JSON.stringify([doc!.pageContent, doc!.metadata]);
      } catch (error) {
        output = `error ${(error as { code?: string }).code ?? String(error)}`;
      }
      hash.update(`${output}\u0000`);
      pages += 1;
    }
    expect(pages).toBe(200);
    // The digest of the outputs loadHtml gives for these pages. The scanner did not change it (it was
    // aa82e00d…149fd6 with the tag pattern too); it changed once, when a table's header row stopped applying to
    // later and nested tables and a head row replaced before use was kept as text.
    expect(hash.digest("hex")).toBe("16711984e371a079df08f71ae620177cbac0bbc3ff786778a35db46164bd9571");
  });

  it("scans a tag with many quoted attributes and no closing '>' in linear time", async () => {
    // Only loadHtml's own scanning is timed: the @omega/memory sanitizer and node reader it calls are stubbed.
    vi.resetModules();
    vi.doMock("@omega/memory/ingest", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      sanitizeHtml: (html: string) => ({ html, drops: [], usedContentRoot: false }),
      readHtmlNodes: () => [{ kind: "text", text: "kept" }]
    }));
    try {
      const { loadHtml: load } = await import("./document-loaders.js");
      const input = (n: number): string => `<p>kept</p><a${" x=\"y\"".repeat(n)} text`;
      const time = (n: number): number => {
        const html = input(n);
        const start = performance.now();
        expect(load(html)[0]!.pageContent).toBe("kept");
        return performance.now() - start;
      };
      // A super-linear scan is already slow at 20 attributes; check that first so a slow scan fails fast.
      expect(time(20)).toBeLessThan(250);
      const n = 20_000;
      time(n);
      const small = Math.max(time(n), 1);
      const large = time(10 * n);
      expect(small).toBeLessThan(1_000);
      expect(large).toBeLessThan(Math.max(15 * small, 50));
      expect(large).toBeLessThan(5_000);
    } finally {
      vi.doUnmock("@omega/memory/ingest");
      vi.resetModules();
    }
  }, 60_000);
});
