# Load a folder of files
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/load-a-folder-of-files/load-a-folder-of-files.ts applies-to=sdk -->

Load every supported file in a local folder, with the loader for each extension, and get `LoadedDocument` values that carry file metadata. Use it when your documents sit in a directory and you want one call to read them all.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Know the `LoadedDocument` shape: `{ pageContent, metadata }` ([Load PDFs, web pages and Office files](load-pdfs-web-pages-and-office-files.md)).

## Steps

<!-- steps -->
### Load the folder

`loadDirectory` walks the folder and its subfolders, picks a loader from each file's extension, and returns the documents in sorted relative-path order. The default loaders cover `.txt`, `.md`, `.csv`, `.json`, `.jsonl`, `.pdf`, `.html`, `.htm`, `.docx` and `.pptx`, the same set `loadDocuments` reads.

The options in the example are:

1. `extensions` loads only those extensions.
2. `exclude` takes glob patterns, matched against each path relative to the folder.
3. `maxFiles` rejects with `too_many_files` when more files qualify.
4. `fileMetadata` adds your own fields to every document.

<!-- include: examples/docs/how-to/retrieval/load-a-folder-of-files/load-a-folder-of-files.ts#L1-L11 -->
```ts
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
```

### Read what was loaded and what was skipped

Each document's metadata has `source` (the absolute path), `fileName`, `extension`, `sizeBytes` and `modifiedAt`. Your `fileMetadata` result cannot replace those keys. `skipped` lists each entry that did not load, with a reason.

<!-- include: examples/docs/how-to/retrieval/load-a-folder-of-files/load-a-folder-of-files.ts#L13-L19 -->
```ts
/** Load the folder, then print each document's file name, first line and any skipped entries. */
export async function main(dir: string) {
  const { documents, skipped } = await loadFolder(dir);
  for (const doc of documents) console.log(`${String(doc.metadata.fileName)}: ${doc.pageContent.split("\n")[0]}`);
  for (const skip of skipped) console.log(`skipped ${skip.path}: ${skip.reason}`);
  return { documents, skipped };
}
```
<!-- /steps -->

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `recursive` | `true` | Walk subfolders. |
| `extensions` | all supported | Lowercase extensions that start with `.`; at most 64. |
| `exclude` | none | Glob patterns on the relative path; at most 64, each up to 256 characters. |
| `includeHidden` | `false` | Load names that start with `.`. |
| `maxFiles` | 10,000 | An integer from 1 to 100,000. The walk also stops after visiting 10 entries per allowed file (`DIRECTORY_LOADER_LIMITS.entriesPerFile`). |
| `maxFileBytes` | none | A file over it is skipped as `too_large`, checked before it is read; the default loaders also read at most this many bytes. |
| `loaders` | none | Per-extension functions that replace the default loader. |
| `onError` | `"skip"` | For a file or subfolder that fails, `"skip"` records `load_failed`; `"throw"` rejects with `unreadable`. |
| `concurrency` | 4 | Files loaded at once, from 1 to 32. The output order does not change. |
| `followSymlinks` | `false` | Follow a symlink only when its real path stays under the folder's real path. |
| `signal` | none | An `AbortSignal`, checked before each file. |

`iterateDirectory` takes the same options and yields `{ path, documents }` for each file, in the same order, so you can index files as they load.

## Skipped entries

Each skip has a `path` relative to the folder and one reason:

- `unsupported_extension`: no loader for the extension, or it is outside `extensions`.
- `excluded`: an `exclude` pattern matched.
- `hidden`: the name starts with `.` and `includeHidden` is off.
- `too_large`: the file is over `maxFileBytes`.
- `load_failed`: the loader threw, for example on malformed JSON or a file that grew past `maxFileBytes`, or a subfolder could not be read.
- `symlink`: the entry is a symlink and `followSymlinks` is off, or it is a second link to a folder already entered through a link.
- `outside_root`: a followed symlink resolves outside the folder.

## Check that it works

From the repository root, run the example. It writes a small handbook folder to a temporary directory and loads it, so it needs no network and no key:

<!-- verified-by: examples/docs/how-to/retrieval/load-a-folder-of-files/load-a-folder-of-files.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/load-a-folder-of-files/load-a-folder-of-files.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/load-a-folder-of-files/load-a-folder-of-files.test.ts --example -->
```text
rates.csv: region: eu
rates.csv: region: us
returns.txt: Returns policy
welcome.md: Welcome to Kestrel
skipped .notes.txt: hidden
skipped drafts/next.md: excluded
skipped logo.png: unsupported_extension
```

## If something goes wrong

`loadDirectory` rejects with a `DirectoryLoaderError`. Its message is fixed per code and holds no file text; a boolean option that is not `true` or `false` is a `TypeError` that names the function and the option, for example `loadDirectory: includeHidden must be true or false.`

- **`invalid_option`:** the folder does not exist or is not a directory, or an option is out of range.
- **`too_many_files`:** more files qualify than `maxFiles`, or the walk visited more than 10 entries per allowed file. Raise it, narrow `extensions`, or add `exclude` patterns.
- **`unreadable`:** the folder itself could not be read, or a file or subfolder failed under `onError: "throw"`; the message names its relative path.
- **`aborted`:** the `signal` aborted.

The loaders read text only and do not run OCR, so a scanned PDF is skipped as `load_failed`.

<details><summary>Source</summary>

`loadDirectory`, `iterateDirectory` and `DirectoryLoaderError` are in `packages/core/src/directory-loader.ts`, with their cases in `packages/core/src/directory-loader.test.ts`.

</details>

## Related

<!-- cards -->
- [Load PDFs, web pages and Office files](load-pdfs-web-pages-and-office-files.md): the loaders behind each extension, and web pages.
- [Enrich documents with metadata](enrich-documents-with-metadata.md): add titles and keywords before you index.
- [Combine keyword and vector search](hybrid-search.md): index the loaded documents and search them.
<!-- /cards -->
