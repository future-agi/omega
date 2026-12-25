// A file of the project whose kind Studio does not load (.tsx, .jsx, .css, .wasm, …): one concern. The worker refuses such a
// file before it reads or runs any of it. That refusal concerns the entry that needs the file, not the worker: nothing was
// loaded, so the other entries go on. Only a refusal for the kind of a file inside the project is taken this way; each
// other refusal of the boundary (a file outside the project, a changed file, a changed loader) still ends the load.

import path from "node:path";
import { isBoundaryFailure } from "../boundary/contracts.js";

export class UnsupportedSourceFile extends Error {
  readonly code = "STUDIO_SOURCE_KIND_UNSUPPORTED";
  constructor(readonly file: string) {
    super(
      `Studio does not load ${path.extname(file) === "" ? "a file without an extension" : `a ${path.extname(file)} file`}.`,
    );
    this.name = "UnsupportedSourceFile";
  }
}

function ownData(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/** The refusal as an error of the entry, or undefined for anything else. Reads own data fields only; `root` is canonical. */
export function unsupportedSourceOf(
  error: unknown,
  root: string,
): UnsupportedSourceFile | undefined {
  if (!isBoundaryFailure(error) || error.code !== "SOURCE_FORMAT_UNSUPPORTED") return undefined;
  const file = ownData(ownData(error, "details"), "unsupportedFile");
  if (typeof file !== "string" || !path.isAbsolute(file)) return undefined;
  const relative = path.relative(root, file);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? undefined
    : new UnsupportedSourceFile(file);
}
