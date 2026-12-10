import { loadGitHubFiles, loadGoogleDriveFiles, loadMicrosoft365Files, loadNotionPages } from "@omega/core";
import type { LoadedDocument } from "@omega/core";

/** The `fetch` the loaders call; pass your own to send requests through a proxy or to record them. */
export type Fetch = typeof fetch;

/** Load the Markdown files of one repository directory and below, at most 50. */
export async function loadDocs(token: string, fetch: Fetch): Promise<LoadedDocument[]> {
  return loadGitHubFiles({ owner: "kestrel", repo: "handbook", path: "docs", extensions: [".md"], maxFiles: 50, token, fetch }); // (1)
}

/** Load the pages of one Notion data source, with their properties in the metadata. */
export async function loadWiki(token: string, fetch: Fetch): Promise<LoadedDocument[]> {
  return loadNotionPages({ dataSourceId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", token, fetch }); // (2)
}

/** Load a Drive folder and its subfolders: Docs as text, Sheets as CSV, text files as they are. */
export async function loadDrive(accessToken: string, fetch: Fetch): Promise<LoadedDocument[]> {
  return loadGoogleDriveFiles({ folderId: "folder1", recursive: true, accessToken, fetch }); // (3)
}

/** Load files from a SharePoint document library by item id. */
export async function loadSharePoint(accessToken: string, fetch: Fetch): Promise<LoadedDocument[]> {
  return loadMicrosoft365Files({ driveId: "b!library-1", itemIds: ["item1", "item2"], accessToken, fetch }); // (4)
}

/** Load from all four sources and print each document's loader, source and first line. */
export async function main(fetch: Fetch) {
  const docs = [...await loadDocs("test-token", fetch), ...await loadWiki("test-token", fetch),
    ...await loadDrive("test-token", fetch), ...await loadSharePoint("test-token", fetch)];
  for (const doc of docs) console.log(`${String(doc.metadata.loader)} ${String(doc.metadata.source)}: ${doc.pageContent.split("\n")[0]}`);
  return docs;
}

if (process.argv[1] === import.meta.filename) await main(globalThis.fetch);
