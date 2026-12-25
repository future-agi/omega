/** Copies the key of a memory on a disk that gives every file the same rights (FAT, NTFS) into the Omega home, where other users cannot read it. */
import { MemoryFileCipher } from "@omega/core";
import { keyBelongsInHome, keyInHomeNotice } from "./project-data-gate.js";
/** The line about the copy when this made one, which happens once for a memory. Undefined when there was nothing to do, or when it did not work: the store then says why it is not used. */
export async function keepMemoryKeyInHome(
  filePath: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    if (!keyBelongsInHome(filePath, env)) return undefined;
    const key = await MemoryFileCipher.keepKeyInHome(filePath);
    return key === undefined ? undefined : keyInHomeNotice(filePath, key);
  } catch {
    return undefined;
  }
}
