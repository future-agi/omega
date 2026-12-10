import { loadDirectory, type DirectoryLoadResult } from "@omega/core";

/** Load the text, Markdown and CSV files of a folder and its subfolders, in sorted path order. */
export async function loadFolder(dir: string): Promise<DirectoryLoadResult> {
  return loadDirectory(dir, {
    extensions: [".txt", ".md", ".csv"], // (1)
    exclude: ["drafts/**"], // (2)
    maxFiles: 500, // (3)
    fileMetadata: (path) => ({ collection: "handbook", path }) // (4)
  });
}

/** Load the folder, then print each document's file name, first line and any skipped entries. */
export async function main(dir: string) {
  const { documents, skipped } = await loadFolder(dir);
  for (const doc of documents) console.log(`${String(doc.metadata.fileName)}: ${doc.pageContent.split("\n")[0]}`);
  for (const skip of skipped) console.log(`skipped ${skip.path}: ${skip.reason}`);
  return { documents, skipped };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".");
