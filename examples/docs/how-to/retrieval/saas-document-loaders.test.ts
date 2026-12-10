// Loads from all four services through one stand-in fetch: no network, token "test-token".
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { loadDocs, loadDrive, loadSharePoint, loadWiki, main } from "./saas-document-loaders.ts";

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const text = (value: string) => new Response(value, { headers: { "content-type": "text/plain" } });
const rich = (content: string) => [{ type: "text", text: { content, link: null }, plain_text: content, href: null }];
const NOTION_PAGE = "11111111-1111-1111-1111-111111111111";
const requests: Array<{ method: string; url: string }> = [];

const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input));
  requests.push({ method: init?.method ?? "GET", url: url.href });
  const { hostname, pathname } = url;
  if (hostname === "api.github.com") {
    const path = decodeURIComponent(pathname.split("/contents/")[1] ?? "");
    if (path === "docs") return json([{ name: "intro.md", path: "docs/intro.md", type: "file", size: 20 }, { name: "logo.png", path: "docs/logo.png", type: "file", size: 4 }]);
    return json({ type: "file", path, sha: "abc123", size: 20, content: Buffer.from("Welcome to Kestrel").toString("base64"), encoding: "base64" });
  }
  if (hostname === "api.notion.com") {
    if (pathname.endsWith("/query")) return json({ results: [{ id: NOTION_PAGE, url: "https://www.notion.so/Runbook", last_edited_time: "2026-11-01T09:00:00.000Z", properties: {} }], next_cursor: null, has_more: false });
    if (pathname.includes("/children")) {
      return json({ object: "list", has_more: false, next_cursor: null, results: [{ object: "block", id: "b1", type: "paragraph", has_children: false, paragraph: { rich_text: rich("Restart the worker first.") } }] });
    }
    return json({ object: "page", id: NOTION_PAGE, url: "https://www.notion.so/Runbook", last_edited_time: "2026-11-01T09:00:00.000Z", parent: { type: "workspace", workspace: true },
      properties: { title: { id: "title", type: "title", title: rich("Runbook") } } });
  }
  if (hostname === "www.googleapis.com") {
    const id = /\/files\/([^/]+?)(\/export)?$/u.exec(pathname);
    if (id === null) return json({ files: [{ id: "doc1", name: "Plan", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-10-01T00:00:00Z", webViewLink: "https://drive.example/doc1" }] });
    return text(`Plan for ${id[1]}`);
  }
  const item = decodeURIComponent(/\/items\/([^/]+?)(\/content)?$/u.exec(pathname)?.[1] ?? "");
  if (pathname.endsWith("/content")) return text(`Policy ${item}`);
  return json({ id: item, name: `${item}.txt`, file: { mimeType: "text/plain" }, webUrl: `https://sp.example/${item}`, lastModifiedDateTime: "2026-10-02T00:00:00Z" });
};

if (process.argv.includes("--example")) {
  await main(fetch);
} else {
  test("a repository loads its Markdown files and skips the rest", async () => {
    const docs = await loadDocs("test-token", fetch);
    assert.deepEqual(docs.map((doc) => doc.metadata.path), ["docs/intro.md"]);
    assert.equal(docs[0]!.metadata.source, "https://github.com/kestrel/handbook/blob/HEAD/docs/intro.md");
  });

  test("a Notion data source loads each row's text with the properties nested", async () => {
    const [doc] = await loadWiki("test-token", fetch);
    assert.equal(doc!.pageContent, "Restart the worker first.");
    assert.equal(doc!.metadata.title, "Runbook");
    assert.ok(typeof doc!.metadata.properties === "object");
  });

  test("a Drive folder loads a Doc as text", async () => {
    const [doc] = await loadDrive("test-token", fetch);
    assert.equal(doc!.pageContent, "Plan for doc1");
    assert.equal(doc!.metadata.loader, "google_drive");
  });

  test("a SharePoint library is read through /drives/{driveId}, never the user's OneDrive", async () => {
    requests.length = 0;
    const docs = await loadSharePoint("test-token", fetch);
    assert.deepEqual(docs.map((doc) => doc.metadata.driveId), ["b!library-1", "b!library-1"]);
    assert.ok(requests.every((request) => request.url.includes("/drives/b!library-1/") && !request.url.includes("/me/drive")));
  });

  test("check that it works: the command prints one line per document", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
    const output = execFileSync(process.execPath, [
      "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
      "examples/docs/how-to/retrieval/saas-document-loaders.test.ts", "--example"
    ], { encoding: "utf8", env });
    assert.equal(output, [
      "github https://github.com/kestrel/handbook/blob/HEAD/docs/intro.md: Welcome to Kestrel",
      "notion https://www.notion.so/Runbook: Restart the worker first.",
      "google_drive https://drive.example/doc1: Plan for doc1",
      "microsoft_365 https://sp.example/item1: Policy item1",
      "microsoft_365 https://sp.example/item2: Policy item2",
      ""
    ].join("\n"));
  });
}
