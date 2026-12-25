import { basename } from "node:path";

/**
 * What `read` gives. When the text of `file` is not valid JSON, the error names the file without its folder: an error of
 * a route goes to the caller, and the folder is the server's own.
 */
export async function withoutFolder<T>(file: string, read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new SyntaxError(error.message.replace(file, () => basename(file)));
  }
}
