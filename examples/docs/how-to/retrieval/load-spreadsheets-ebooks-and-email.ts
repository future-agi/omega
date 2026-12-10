import { basename } from "node:path";
import { loadEmail, loadEpub, loadXlsx, type LoadedDocument } from "@omega/core";

/** Load a workbook, one document per sheet; use `mode: "row"` for one document per row. */
export async function loadWorkbook(path: string): Promise<LoadedDocument[]> {
  return loadXlsx(path, { mode: "sheet", maxBytes: 8 * 1024 * 1024 }); // (1)
}

/** Load a book, one document per chapter in reading order. */
export async function loadBook(path: string): Promise<LoadedDocument[]> {
  return loadEpub(path, { mode: "chapter" }); // (1)
}

/** Load a message and up to five of its attachments, each as its own document. */
export async function loadMessage(path: string): Promise<LoadedDocument[]> {
  return loadEmail(path, { attachments: true, maxAttachments: 5 }); // (1)
}

/** Where a document came from: its file, then its sheet, chapter or attachment. */
export function label(doc: LoadedDocument): string {
  const { source, sheet, chapter, attachment } = doc.metadata;
  const name = basename(String(source));
  if (sheet !== undefined) return `${name} sheet ${String(sheet)}${attachment === undefined ? "" : ` in ${String(attachment)}`}`;
  if (chapter !== undefined) return `${name} chapter ${String(chapter)}`;
  return attachment === undefined ? name : `${name} attachment ${String(attachment)}`;
}

/** Load one workbook, one book and one message, and print the first line of each document. */
export async function main(workbook: string, book: string, message: string) {
  const docs = [...await loadWorkbook(workbook), ...await loadBook(book), ...await loadMessage(message)];
  for (const doc of docs) console.log(`${label(doc)}: ${doc.pageContent.split("\n")[0]}`);
  return docs;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]!, process.argv[3]!, process.argv[4]!);
