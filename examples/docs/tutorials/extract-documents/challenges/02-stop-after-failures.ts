// Challenge 2 of "Extract structured data from a pile of documents": a folder from a broken scanner
// fails file after file. Stop the sweep after three failures instead of paying for every file.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { runWideResearch } from "@future-agi/omega-core";
import { extractWithRepair, type Extractor } from "../02-repair.ts";
import { textFiles } from "../03-extract-a-folder.ts";

export async function extractUntilFailures(
  app: Extractor,
  folder: string,
  maxFailures = 3,
  reader = textFiles
) {
  const files = (await readdir(folder)).filter((file) => reader.accepts(file)).sort();
  const stop = new AbortController();
  let failures = 0;
  return runWideResearch({
    items: files,
    concurrency: 4,
    signal: stop.signal, // (1)
    onItemDone: ({ ok, error }) => {
      if (!ok && error !== "aborted" && ++failures >= maxFailures) stop.abort(); // (2)
    },
    worker: async (file) => extractWithRepair(app, await reader.read(join(folder, file)))
  });
}
