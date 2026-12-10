// Loads fixture files built in the test (a two-page PDF, an HTML page, a Word document and a two-slide deck)
// and crawls a fake site through an injected fetch: no network, no binary files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { docxPackage, paragraph, pptxPackage, textShape } from "../../../../packages/core/src/office-package.fixture.ts";
import { label, loadFiles, loadPage, loadSite, main } from "./load-documents.ts";

/** A minimal text PDF: one uncompressed content stream per page. */
function pdf(pages: string[]): Uint8Array {
  const objects = ["<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Kids[${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}]/Count ${pages.length}`
    + `/Resources<</Font<</F1 ${3 + pages.length * 2} 0 R>>>>>>`];
  pages.forEach((text, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(`<</Type/Page/Parent 2 0 R/Contents ${4 + i * 2} 0 R>>`, `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  objects.push("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  const body = objects.map((object, i) => `${i + 1} 0 obj\n${object}\nendobj\n`).join("");
  return new TextEncoder().encode(`%PDF-1.4\n${body}trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`);
}

const html = (title: string, text: string, links: string[] = []) => `<!doctype html><html><head><title>${title}</title></head><body>`
  + `<nav><a href="/">Home</a> <a href="/pricing">Pricing and plans</a></nav><main><h1>${title}</h1><p>${text}</p>`
  + `${links.map((href) => `<a href="${href}">${href}</a>`).join(" ")}</main><footer>Copyright Kestrel Logistics. All rights reserved.</footer></body></html>`;

/** A fake site: three pages under https://docs.example.com and one elsewhere that the crawl does not follow. */
const SITE: Record<string, string> = {
  "https://docs.example.com/": html("Kestrel docs", "Start here to track shipments and manage returns.", ["/returns", "/tracking", "https://other.example.org/"]),
  "https://docs.example.com/returns": html("Returns", "Refunds are issued within fourteen days of a return."),
  "https://docs.example.com/tracking": html("Tracking", "Every parcel gets a tracking number when it ships."),
  "https://other.example.org/": html("Elsewhere", "This page belongs to another site and is not crawled.")
};
const requests: string[] = [];
const fetch = async (url: string) => {
  requests.push(url);
  return Object.hasOwn(SITE, url)
    ? new Response(SITE[url], { headers: { "content-type": "text/html" } })
    : new Response("not found", { status: 404 });
};

async function files(): Promise<{ dir: string; paths: string[] }> {
  const base = resolve(".omega/docs-examples");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "load-documents-"));
  const paths = ["report.pdf", "policy.html", "contract.docx", "deck.pptx"].map((name) => join(dir, name));
  await writeFile(paths[0]!, pdf(["Kestrel Logistics quarterly report", "Revenue grew by twelve percent."]));
  await writeFile(paths[1]!, html("Returns policy", "Opened items can be returned within thirty days if unused."));
  await writeFile(paths[2]!, docxPackage({ body: paragraph("Service agreement") + paragraph("Payment is due within thirty days.") }));
  await writeFile(paths[3]!, pptxPackage([{ shapes: textShape("Quarterly review", "title") }, { shapes: textShape("Next steps", "title") }]));
  return { dir, paths };
}

async function example() {
  const { dir, paths } = await files();
  try {
    return await main(paths, "https://docs.example.com/", fetch);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

if (process.argv.includes("--example")) {
  await example();
} else {
  test("files load by extension: a document per PDF page and per slide", async () => {
    const { dir, paths } = await files();
    try {
      const docs = await loadFiles(paths);
      assert.deepEqual(docs.map(label), ["report.pdf p1", "report.pdf p2", "policy.html", "contract.docx", "deck.pptx s1", "deck.pptx s2"]);
      assert.deepEqual(docs[0]!.metadata, { source: paths[0], page: 1, totalPages: 2 });
      assert.equal(docs[2]!.metadata.title, "Returns policy");
      assert.doesNotMatch(docs[2]!.pageContent, /Pricing and plans|Copyright/u);
      assert.equal(docs[3]!.pageContent, "Service agreement\nPayment is due within thirty days.");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a web page loads through the injected fetch", async () => {
    const [doc] = await loadPage("https://docs.example.com/returns", fetch);
    assert.deepEqual(doc!.metadata, { source: "https://docs.example.com/returns", title: "Returns" });
    assert.match(doc!.pageContent, /Refunds are issued/u);
  });

  test("the crawl stays on the start URL's origin", async () => {
    requests.length = 0;
    const docs = await loadSite("https://docs.example.com/", fetch);
    assert.deepEqual(docs.map((doc) => [doc.metadata.source, doc.metadata.depth]), [
      ["https://docs.example.com/", 0], ["https://docs.example.com/returns", 1], ["https://docs.example.com/tracking", 1]
    ]);
    assert.ok(!requests.includes("https://other.example.org/"));
  });

  test("check that it works: the command prints one line per document", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
    const output = execFileSync(process.execPath, [
      "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
      "examples/docs/how-to/retrieval/load-documents.test.ts", "--example"
    ], { encoding: "utf8", env });
    assert.equal(output, [
      "report.pdf p1: Kestrel Logistics quarterly report",
      "report.pdf p2: Revenue grew by twelve percent.",
      "policy.html: Returns policy",
      "contract.docx: Service agreement",
      "deck.pptx s1: # Quarterly review",
      "deck.pptx s2: # Next steps",
      "https://docs.example.com/: Kestrel docs",
      "https://docs.example.com/returns: Returns",
      "https://docs.example.com/tracking: Tracking",
      ""
    ].join("\n"));
  });
}
